import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { ARCHIVE_TASK_TABLES, installPackWriteMonitor } from "./write-monitor";
import { createStore } from "../api";
import { createContextPackStore } from "../context-pack/store";
import { assertContextPackRecordBudget } from "./card-size";
import { createPlanStore } from "../plans/store";
import { DEFAULT_SESSION_ROLES } from "../shared/session-roles";

it("validates final state at the outer commit and rolls back direct, nested and exec writes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const db = bb.storage.database();
  try {
    db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT); CREATE TABLE task_context_pack_versions(task_id TEXT,version INTEGER); CREATE TABLE comments(task_id TEXT,value TEXT); INSERT INTO tasks VALUES ('a','p'); INSERT INTO task_context_pack_versions VALUES ('a',1);");
    const calls: string[] = [];
    installPackWriteMonitor(db, id => {
      calls.push(id);
      if (db.prepare<[string]>("SELECT 1 FROM comments WHERE task_id=? AND length(value)>5").get(id)) throw new Error("limit");
    });
    const insert = db.prepare("INSERT INTO comments(task_id,value) VALUES (?,?)");
    expect(() => insert.run("a", "too large")).toThrow("limit");
    expect(db.prepare("SELECT * FROM comments").all()).toEqual([]);
    expect(() => db.exec("INSERT INTO comments VALUES ('a','too large')")).toThrow("limit");
    expect(db.prepare("SELECT * FROM comments").all()).toEqual([]);
    db.transaction(() => {
      insert.run("a", "too large");
      db.transaction(() => db.prepare("UPDATE comments SET value='ok' WHERE task_id='a'").run())();
    })();
    expect(db.prepare("SELECT value FROM comments").get()).toEqual({ value: "ok" });
    expect(calls).toEqual(["a", "a", "a"]);
  } finally { await harness.dispose(); }
});


it("measures only affected cards unless the project's archive role flag changes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const db = bb.storage.database();
  try {
    db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT);
      CREATE TABLE task_context_pack_versions(task_id TEXT,version INTEGER);
      CREATE TABLE task_threads(task_id TEXT,role TEXT);
      CREATE TABLE task_retired_leads(task_id TEXT);
      CREATE TABLE session_roles(project_id TEXT,roles TEXT);
      CREATE TABLE housekeeping(task_id TEXT,value TEXT);
      INSERT INTO tasks VALUES ('a','p'),('b','p'),('c','p');
      INSERT INTO task_context_pack_versions VALUES ('a',1),('b',1);`);
    const calls: string[] = [];
    let rejectB = false;
    installPackWriteMonitor(db, id => { calls.push(id); if (rejectB && id === "b") throw new Error("limit"); });
    const role = db.prepare("INSERT INTO task_threads VALUES (?,?)");
    role.run("c", "executor");
    expect(calls.sort()).toEqual(["a", "b"]); // first role changes every record
    calls.length = 0;
    rejectB = true;
    role.run("a", "executor");
    expect(calls).toEqual(["a"]);
    calls.length = 0;
    role.run("c", "planner");
    expect(calls).toEqual([]);
    db.prepare("INSERT INTO housekeeping VALUES (?,?)").run("a", "ignored");
    expect(calls).toEqual([]);
    expect(() => db.prepare("DELETE FROM task_threads").run()).toThrow("limit");
    expect(db.prepare("SELECT count(*) AS n FROM task_threads").get()).toEqual({ n: 3 });
    calls.length = 0;
    db.transaction(() => {
      try { db.transaction(() => { db.prepare("DELETE FROM task_threads").run(); throw new Error("rollback"); })(); } catch { /* rolled back savepoint */ }
      role.run("c", "reviewer");
    })();
    expect(calls).toEqual([]);
    rejectB = false;
    db.prepare("DELETE FROM task_threads").run();
    calls.length = 0;
    db.prepare("INSERT INTO session_roles VALUES (?,?)").run("p", JSON.stringify(DEFAULT_SESSION_ROLES));
    expect(calls).toEqual([]);
    db.prepare("UPDATE session_roles SET roles=? WHERE project_id=?").run(JSON.stringify([{ key: "reviewer", label: "Reviewer" }]), "p");
    expect(calls.sort()).toEqual(["a", "b"]);
    calls.length = 0;
    db.prepare("DELETE FROM session_roles WHERE project_id=?").run("p");
    expect(calls.sort()).toEqual(["a", "b"]);
  } finally { await harness.dispose(); }
});


it("monitors task-owned tables read while measuring an archive record", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const db = bb.storage.database();
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Capture", prefix: "CAP", color: "blue" });
    store.tasks.updateProject(project.id, { planning: "optional" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    createPlanStore(db, store.tasks).save({ taskId: task.id, op: "replace", baseVersion: 0, body: "Plan", summary: "First", author: { kind: "person", threadId: null, name: "Owner" } });
    createContextPackStore(bb, store).save(task.id, { scope: [], files: [], uiComponents: [], sources: [] }, { kind: "person", threadId: null, name: "Owner" });
    const seen = new Set<string>();
    const prepare = db.prepare.bind(db);
    Object.defineProperty(db, "prepare", { configurable: true, writable: true, value(sql: string) {
      for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)) seen.add(match[1]!);
      return prepare(sql);
    } });
    assertContextPackRecordBudget(bb, store, task.id);
    const special = new Set(["attachments", "staffing_roles", "plan_iteration_holds"]);
    for (const table of seen) {
      const columns = prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
      if (columns.some(column => column.name === "task_id")) expect(ARCHIVE_TASK_TABLES.has(table) || special.has(table), table).toBe(true);
    }
    expect(seen.has("task_plan_versions")).toBe(true);
    expect(seen.has("task_context_pack_versions")).toBe(true);
  } finally { await harness.dispose(); }
});


it("atomically checks both projects when moving a card changes their role flags", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const db = bb.storage.database();
  try {
    db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT);
      CREATE TABLE task_context_pack_versions(task_id TEXT,version INTEGER);
      CREATE TABLE task_threads(task_id TEXT,role TEXT);
      CREATE TABLE task_retired_leads(task_id TEXT);
      CREATE TABLE session_roles(project_id TEXT,roles TEXT);
      INSERT INTO tasks VALUES ('source','p'),('target','q'),('moving','p');
      INSERT INTO task_context_pack_versions VALUES ('source',1),('target',1);
      INSERT INTO task_threads VALUES ('moving','executor');`);
    const calls: string[] = [];
    let rejectTarget = true;
    installPackWriteMonitor(db, id => { calls.push(id); if (rejectTarget && id === "target") throw new Error("limit"); });
    const move = db.prepare("UPDATE tasks SET project_id=? WHERE id=?");
    expect(() => move.run("q", "moving")).toThrow("limit");
    expect(db.prepare("SELECT project_id FROM tasks WHERE id='moving'").get()).toEqual({ project_id: "p" });
    rejectTarget = false;
    calls.length = 0;
    move.run("q", "moving");
    expect(calls.sort()).toEqual(["source", "target"]);
    expect(db.prepare("SELECT project_id FROM tasks WHERE id='moving'").get()).toEqual({ project_id: "q" });
  } finally { await harness.dispose(); }
});
