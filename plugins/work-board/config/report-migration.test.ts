import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "../api";
import { initializeTasksSchema } from "../db/schema";
import { reportRoute, reportTypes, setReportRoute, setReportGuidance } from "./report-notifications";

it.each(["ready", "question", "blocker"])("preserves disabled and removed %s routes across startup", async kind => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const db = bb.storage.database();
    setReportRoute(db, project.id, kind, "none");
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

it("preserves each project's active routes and defaults through repeated startup", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb), db = bb.storage.database();
    const steer = store.tasks.createProject({ name: "Steer", prefix: "STR", color: "blue" });
    const queue = store.tasks.createProject({ name: "Queue", prefix: "QUE", color: "blue" });
    setReportRoute(db, steer.id, "ready", null);
    setReportGuidance(db, steer.id, "custom", "when", "Send an update.");
    setReportRoute(db, steer.id, "custom", "manager");
    setReportRoute(db, steer.id, "gone", null);
    const insertMode = db.prepare("INSERT INTO report_type_modes(project_id,kind,mode) VALUES (?, ?, 'steer')");
    for (const kind of ["blocker", "custom", "question"]) insertMode.run(steer.id, kind);
    initializeTasksSchema(db); initializeTasksSchema(db);
    const modes = db.prepare<[string], {kind: string; mode: string}>("SELECT kind,mode FROM report_type_modes WHERE project_id=? ORDER BY kind");
    expect(modes.all(steer.id)).toEqual([{ kind: "blocker", mode: "steer" }, { kind: "custom", mode: "steer" }, { kind: "question", mode: "steer" }]);
    expect(modes.all(queue.id)).toEqual([]);
    setReportRoute(db, steer.id, "question", null);
    setReportRoute(db, steer.id, "question", "lead");
    expect(modes.all(steer.id).map(row => row.kind)).toEqual(["blocker", "custom"]);
  } finally { await harness.dispose(); }
});

it("upgrades an existing baseline database without a guidance table", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb), db = bb.storage.database();
    const project = store.tasks.createProject({name: "Example", prefix: "EXA", color: "blue"});
    setReportRoute(db, project.id, "ready", "manager");
    db.exec("DROP TABLE report_type_guidance; DELETE FROM schema_version WHERE version=143;");
    initializeTasksSchema(db);
    expect(reportRoute(db, project.id, "ready")).toBe("manager");
    expect(db.prepare("SELECT version FROM schema_version WHERE version=143").get()).toEqual({version: 143});
    setReportGuidance(db, project.id, "ready", "when", "Keep this guidance.");
    initializeTasksSchema(db);
    expect(db.prepare<[string], {sender: string}>("SELECT sender FROM report_type_guidance WHERE project_id=? AND kind='ready'").get(project.id)?.sender).toBe("Keep this guidance.");
  } finally { await harness.dispose(); }
});
