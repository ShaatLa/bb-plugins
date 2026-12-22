import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "../api";
import { initializeTasksSchema, MIGRATIONS } from "../db/schema";
import { queueDispatchMode } from "../queue/auto-settings";
import { reportDeliveryMode, setReportDeliveryMode, setReportRoute } from "./report-notifications";

const versionOf = (text: string) => {
  const version = MIGRATIONS.findIndex((migration) => typeof migration === "string" && migration.includes(text)) + 1;
  expect(version).toBeGreaterThan(0);
  return version;
};

it.each(["0.226.0", "pre-0.226.0"] as const)("preserves queue opt-in and report delivery settings upgrading from %s", async (from) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb), db = bb.storage.database();
    const first = store.tasks.createProject({ name: "First", prefix: "FST", color: "blue" });
    const second = store.tasks.createProject({ name: "Second", prefix: "SND", color: "red" });
    setReportRoute(db, first.id, "custom", "manager");
    setReportDeliveryMode(db, first.id, "ready", "steer");
    setReportDeliveryMode(db, first.id, "custom", "steer");
    setReportDeliveryMode(db, second.id, "question", "steer");
    db.prepare("INSERT INTO queue_auto_dispatch(project_id,enabled,changed_at) VALUES (?,1,?),(?,0,?)").run(first.id, "2026-01-01", second.id, "2026-01-01");
    db.exec("DROP TABLE queue_dispatch_modes; DROP TABLE auto_reconcile_expectations; ALTER TABLE scheduled_starts DROP COLUMN origin; ALTER TABLE scheduled_starts DROP COLUMN retry_after; ALTER TABLE scheduled_starts DROP COLUMN auto_attach_blocked; ALTER TABLE scheduled_starts DROP COLUMN pending_refusal_retryable;");
    db.prepare("DELETE FROM schema_version WHERE version IN (?,?,?)").run(versionOf("CREATE TABLE queue_dispatch_modes"), versionOf("ADD COLUMN pending_refusal_retryable"), versionOf("CREATE TABLE auto_reconcile_expectations"));
    if (from === "pre-0.226.0") {
      db.exec("DROP TABLE report_type_modes; CREATE TABLE report_delivery_modes (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK(mode IN ('queue','steer')));");
      db.prepare("INSERT INTO report_delivery_modes VALUES (?,?),(?,?)").run(first.id, "steer", second.id, "queue");
      db.prepare("DELETE FROM schema_version WHERE version=?").run(versionOf("CREATE TABLE report_type_modes ("));
    }
    initializeTasksSchema(db); initializeTasksSchema(db);
    expect(queueDispatchMode(db, first.id)).toBe("auto");
    expect(queueDispatchMode(db, second.id)).toBe("remind");
    expect(reportDeliveryMode(db, first.id, "ready")).toBe("steer");
    expect(reportDeliveryMode(db, first.id, "custom")).toBe("steer");
    expect(reportDeliveryMode(db, second.id, "question")).toBe(from === "0.226.0" ? "steer" : "queue");
  } finally { await harness.dispose(); }
});
