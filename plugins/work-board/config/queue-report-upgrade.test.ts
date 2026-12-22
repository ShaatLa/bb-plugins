import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { createStore } from "../api";
import { initializeTasksSchema } from "../db/schema";
import { queueDispatchMode } from "../queue/auto-settings";
import { reportDeliveryMode, setReportDeliveryMode, setReportRoute, setReportGuidance } from "./report-notifications";

it.each(["steer", "queue"] as const)("preserves queue opt-in and report delivery settings for %s", async (from) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb), db = bb.storage.database();
    const first = store.tasks.createProject({ name: "First", prefix: "FST", color: "blue" });
    const second = store.tasks.createProject({ name: "Second", prefix: "SND", color: "red" });
    setReportGuidance(db, first.id, "custom", "when", "Send an update.");
    setReportRoute(db, first.id, "custom", "manager");
    setReportDeliveryMode(db, first.id, "ready", "steer");
    setReportDeliveryMode(db, first.id, "custom", "steer");
    setReportDeliveryMode(db, second.id, "question", "steer");
    db.prepare("INSERT INTO queue_dispatch_modes(project_id,mode,changed_at) VALUES (?, 'auto', ?), (?, 'remind', ?)").run(first.id, "2026-01-01", second.id, "2026-01-01");
    if (from === "queue") setReportDeliveryMode(db, second.id, "question", "queue");
    initializeTasksSchema(db); initializeTasksSchema(db);
    expect(queueDispatchMode(db, first.id)).toBe("auto");
    expect(queueDispatchMode(db, second.id)).toBe("remind");
    expect(reportDeliveryMode(db, first.id, "ready")).toBe("steer");
    expect(reportDeliveryMode(db, first.id, "custom")).toBe("steer");
    expect(reportDeliveryMode(db, second.id, "question")).toBe(from === "steer" ? "steer" : "queue");
  } finally { await harness.dispose(); }
});
