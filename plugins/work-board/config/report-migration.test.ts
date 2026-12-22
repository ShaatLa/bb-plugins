import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "../api";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { reportRoute, reportTypes, setReportRoute } from "./report-notifications";

it.each(["ready", "question", "blocker"])("migrates disabled %s without recreating a removed default", async kind => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const db = bb.storage.database();
    db.exec("DROP TRIGGER report_progress_revision; DROP TABLE report_delivery_log; DROP TABLE report_type_modes; DROP TABLE report_type_routes; ALTER TABLE tasks DROP COLUMN progress_revision; ALTER TABLE tasks DROP COLUMN progress_kind;");
    const reportRouteVersion = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("CREATE TABLE report_type_routes (")) + 1;
    const reportUpVersion = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("CREATE TABLE report_type_routes_next")) + 1;
    const reportModesVersion = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("CREATE TABLE report_type_modes (")) + 1;
    db.prepare("DELETE FROM schema_version WHERE version IN (?, ?, ?)").run(reportRouteVersion, reportUpVersion, reportModesVersion);
    db.prepare("INSERT INTO report_notification_overrides(project_id,kind) VALUES (?,?)").run(project.id, kind);
    initializeTasksSchema(db);
    expect(reportRoute(db, project.id, kind)).toBe("none");
    for (const other of ["ready", "question", "blocker"].filter(x => x !== kind)) expect(reportRoute(db, project.id, other)).toBe("lead");
    setReportRoute(db, project.id, kind, null);
    initializeTasksSchema(db);
    expect(reportRoute(db, project.id, kind)).toBeNull();
    expect(reportTypes(db, project.id)).not.toContain(kind);
  } finally { await harness.dispose(); }
});

it("settles interrupted journal entries as unknown at startup without retrying", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Card" });
    const db = bb.storage.database();
    db.prepare("INSERT INTO report_delivery_log(report_id,created_at,project_id,task_id,task_key,sender,kind,incident,route,target_role,target_thread,mode,outcome,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("example-report", "2026-01-01", project.id, task.id, task.key, "thr_sender", "ready", 0, "lead", "lead", "thr_lead", "queue", "pending", "pending");
    initializeTasksSchema(db);
    expect(db.prepare<[], {outcome: string; reason: string}>("SELECT outcome,reason FROM report_delivery_log").get()).toEqual({ outcome: "unknown", reason: "restart" });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
  } finally { await harness.dispose(); }
});

it("migrates each project's active routes and preserves defaults through repeated startup", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb), db = bb.storage.database();
    const steer = store.tasks.createProject({ name: "Steer", prefix: "STR", color: "blue" });
    const queue = store.tasks.createProject({ name: "Queue", prefix: "QUE", color: "blue" });
    setReportRoute(db, steer.id, "ready", null);
    setReportRoute(db, steer.id, "custom", "manager");
    setReportRoute(db, steer.id, "gone", null);
    db.exec("DROP TABLE report_type_modes; CREATE TABLE report_delivery_modes (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK(mode IN ('queue','steer')));");
    const reportModesVersion = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("CREATE TABLE report_type_modes (")) + 1;
    db.prepare("DELETE FROM schema_version WHERE version=?").run(reportModesVersion);
    db.prepare("INSERT INTO report_delivery_modes VALUES (?,?)").run(steer.id, "steer");
    db.prepare("INSERT INTO report_delivery_modes VALUES (?,?)").run(queue.id, "queue");
    initializeTasksSchema(db); initializeTasksSchema(db);
    const modes = db.prepare<[string], {kind: string; mode: string}>("SELECT kind,mode FROM report_type_modes WHERE project_id=? ORDER BY kind");
    expect(modes.all(steer.id)).toEqual([{ kind: "blocker", mode: "steer" }, { kind: "custom", mode: "steer" }, { kind: "question", mode: "steer" }]);
    expect(modes.all(queue.id)).toEqual([]);
    setReportRoute(db, steer.id, "question", null);
    setReportRoute(db, steer.id, "question", "lead");
    expect(modes.all(steer.id).map(row => row.kind)).toEqual(["blocker", "custom"]);
  } finally { await harness.dispose(); }
});
