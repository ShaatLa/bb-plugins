import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createMetrics } from "./metrics";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });
const project = "proj_example";
function host(projects = [{ id: project, name: "Example" }]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: { projects: { list: async () => projects } } });
  disposals.push(() => harness.lifecycle.dispose());
  return { bb, db: bb.storage.database() };
}
const today = () => new Date().toISOString().slice(0, 10);

it("adds the staffed columns over existing events and keeps their daily totals", async () => {
  const { bb, db } = host();
  // The schema as it was before staffed events: seven columns, the daily projection and its trigger.
  db.exec(`CREATE TABLE gate_experiment_events (timestamp TEXT NOT NULL, projectId TEXT NOT NULL, arm TEXT NOT NULL, card TEXT NOT NULL,
      planPartRequested INTEGER NOT NULL, reason TEXT NOT NULL, childThreadId TEXT);
    CREATE TABLE gate_experiment_daily (day TEXT NOT NULL, projectId TEXT NOT NULL, arm TEXT NOT NULL,
      planPartRequested INTEGER NOT NULL, starts INTEGER NOT NULL, refusals INTEGER NOT NULL, PRIMARY KEY (day, projectId, arm, planPartRequested));
    CREATE TABLE gate_metrics_migrations (name TEXT PRIMARY KEY);
    INSERT INTO gate_metrics_migrations VALUES ('experiment-daily-v1');
    CREATE TRIGGER gate_experiment_daily_insert AFTER INSERT ON gate_experiment_events BEGIN
      INSERT INTO gate_experiment_daily VALUES (substr(NEW.timestamp, 1, 10), NEW.projectId, NEW.arm, NEW.planPartRequested,
        NEW.reason = 'success', NEW.reason <> 'success')
      ON CONFLICT(day, projectId, arm, planPartRequested) DO UPDATE SET starts = starts + excluded.starts, refusals = refusals + excluded.refusals;
    END;`);
  db.prepare("INSERT INTO gate_experiment_events VALUES (?, ?, 'A', 'EXA-1', 1, 'success', 'thr_old')").run(`${today()}T00:00:01.000Z`, project);
  const metrics = await createMetrics(bb, db);
  const columns = db.prepare<[], { name: string }>("PRAGMA table_info(gate_experiment_events)").all().map(column => column.name);
  expect(columns).toEqual(expect.arrayContaining(["launchKind", "inlineBriefBytes"]));
  // Reopening is a no-op, and the old event keeps its shape.
  await createMetrics(bb, db);
  metrics.assignStaffedExperiment("staffing:one", project, { arm: "A", card: "EXA-2", planPartRequested: true });
  metrics.recordStaffedSuccess("staffing:one", "thr_new");
  const report = await metrics.report({ events: true });
  expect(report.experimentEvents).toEqual([
    expect.objectContaining({ card: "EXA-2", launchKind: "staffed" }),
    { timestamp: `${today()}T00:00:01.000Z`, projectId: project, arm: "A", card: "EXA-1", planPartRequested: true, reason: "success", childThreadId: "thr_old" },
  ]);
  expect(report.experimentEvents![0]).not.toHaveProperty("inlineBriefBytes");
  expect(report.projects[0].experimentArms).toEqual([{ arm: "A", planPartRequested: true, starts: 2, refusals: 0 }]);
});

it("fixes a staffed assignment once, writes one event per key and survives raw cleanup", async () => {
  const { bb, db } = host();
  const metrics = await createMetrics(bb, db);
  metrics.assignStaffedExperiment("staffing:one", project, { arm: "B", card: "EXA-1", planPartRequested: true }, 0);
  // A replay never changes the group or the stored brief length.
  metrics.assignStaffedExperiment("staffing:one", project, { arm: "A", card: "EXA-9", planPartRequested: false }, 99);
  metrics.recordStaffedSuccess("staffing:missing", "thr_other");
  metrics.recordStaffedSuccess("staffing:one", "thr_child");
  metrics.recordStaffedRefusal("staffing:one", "late_refusal");
  metrics.recordStaffedSuccess("staffing:one", "thr_child");
  const event = { arm: "B", card: "EXA-1", planPartRequested: true, reason: "success", childThreadId: "thr_child", launchKind: "staffed", inlineBriefBytes: 0 };
  expect((await metrics.report({ events: true })).experimentEvents).toEqual([expect.objectContaining(event)]);
  // Raw events expire after 30 days, but the key stays, so a replay cannot add the event back.
  db.exec("DELETE FROM gate_experiment_events");
  metrics.recordStaffedSuccess("staffing:one", "thr_child");
  const after = await metrics.report({ events: true });
  expect(after).not.toHaveProperty("experimentEvents");
  expect(after.projects[0].experimentArms).toEqual([{ arm: "B", planPartRequested: true, starts: 1, refusals: 0 }]);
});

it("keeps a refusal without a child and reports an A launch without a brief length", async () => {
  const { bb, db } = host();
  const metrics = await createMetrics(bb, db);
  metrics.assignStaffedExperiment("staffing-v2:a", project, { arm: "A", card: "EXA-1", planPartRequested: false }, 12);
  metrics.recordStaffedRefusal("staffing-v2:a", "stale_claim");
  const [event] = (await metrics.report({ events: true })).experimentEvents!;
  expect(event).toEqual({ timestamp: expect.any(String), projectId: project, arm: "A", card: "EXA-1", planPartRequested: false,
    reason: "stale_claim", childThreadId: null, launchKind: "staffed" });
  expect((await metrics.report({})).projects[0].experimentArms).toEqual([{ arm: "A", planPartRequested: false, starts: 0, refusals: 1 }]);
});
