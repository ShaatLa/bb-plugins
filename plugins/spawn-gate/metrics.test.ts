import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createMetrics } from "./metrics";
import plugin from "./server";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const dispose of disposals.splice(0)) await dispose(); });
const project = "proj_example";
function host(projects = [{ id: project, name: "Example" }]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: { projects: { list: async () => projects } } });
  disposals.push(() => harness.lifecycle.dispose());
  return { bb, harness, db: bb.storage.database() };
}
const today = () => new Date().toISOString().slice(0, 10);
type Db = ReturnType<typeof host>["db"];
/** The row an earlier release stored for a staffed attempt before its dispatch. */
const assigned = (db: Db, key: string, arm: "A" | "B", card: string, part: boolean, bytes: number | null) =>
  db.prepare("INSERT INTO gate_staffed_experiment_v1 VALUES (?, ?, ?, ?, ?, ?, NULL)").run(key, project, arm, card, Number(part), bytes);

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
  assigned(db, "staffing:one", "A", "EXA-2", true, null);
  metrics.recordStaffedSuccess("staffing:one", "thr_new");
  const report = await metrics.report({ events: true });
  expect(report.experimentEvents).toEqual([
    expect.objectContaining({ card: "EXA-2", launchKind: "staffed" }),
    { timestamp: `${today()}T00:00:01.000Z`, projectId: project, arm: "A", card: "EXA-1", planPartRequested: true, reason: "success", childThreadId: "thr_old" },
  ]);
  expect(report.experimentEvents![0]).not.toHaveProperty("inlineBriefBytes");
  expect(report.projects[0].experimentArms).toEqual([{ arm: "A", planPartRequested: true, starts: 2, refusals: 0 }]);
});

it("writes one event per stored staffed assignment and survives raw cleanup", async () => {
  const { bb, db } = host();
  const metrics = await createMetrics(bb, db);
  assigned(db, "staffing:one", "B", "EXA-1", true, 0);
  metrics.recordStaffedSuccess("staffing:missing", "thr_other");
  metrics.recordStaffedSuccess("staffing:one", "thr_child");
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

it("keeps an assignment unrecorded when its event write fails and writes it later with the first-seen time", async () => {
  const { bb, db } = host();
  const metrics = await createMetrics(bb, db);
  assigned(db, "staffing:one", "A", "EXA-1", false, null);
  const seen = `${today()}T00:00:02.000Z`;
  db.exec("CREATE TRIGGER fail_staffed_event BEFORE INSERT ON gate_experiment_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  metrics.recordStaffedSuccess("staffing:one", "thr_child", seen);
  expect(db.prepare("SELECT recordedAt FROM gate_staffed_experiment_v1").all()).toEqual([{ recordedAt: null }]);
  db.exec("DROP TRIGGER fail_staffed_event");
  metrics.recordStaffedSuccess("staffing:one", "thr_child", seen);
  expect((await metrics.report({ events: true })).experimentEvents).toEqual([expect.objectContaining({ timestamp: seen, childThreadId: "thr_child" })]);
});

it("reports historical staffed events beside new ordinary ones through the CLI for a fixed window", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-10T12:00:00.000Z"), toFake: ["Date"] });
  const { bb, harness, db } = host();
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  await plugin(bb);
  const metrics = await createMetrics(bb, db);
  const stored = db.prepare("INSERT INTO gate_experiment_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const at = (second: number) => `2026-12-10T00:00:0${second}.000Z`;
  stored.run(at(1), project, "B", "EXA-1", 1, "success", "thr_b", "staffed", 30);
  stored.run(at(2), project, "A", "EXA-2", 0, "stale_claim", null, "staffed", null);
  stored.run(at(3), project, "B", "EXA-3", 1, "success", "thr_ordinary", null, null);
  metrics.record(project, "start", "success", { experiment: { arm: "A", card: "EXA-4", planPartRequested: false }, childThreadId: "thr_new" });
  const cli = await harness.behavior.runCli(["report", "--from", "2026-12-09", "--to", "2026-12-23", "--events", "--json"]);
  expect(cli.exitCode).toBe(0);
  const { from, to, projects, experimentEvents } = JSON.parse(cli.stdout!) as Awaited<ReturnType<typeof metrics.report>>;
  expect({ from, to }).toEqual({ from: "2026-12-09", to: "2026-12-23" });
  expect(projects.map(row => row.experimentArms)).toStrictEqual([[
    { arm: "A", starts: 1, refusals: 1, planPartRequested: false },
    { arm: "B", starts: 2, refusals: 0, planPartRequested: true },
  ]]);
  expect(experimentEvents).toStrictEqual([
    { timestamp: "2026-12-10T12:00:00.000Z", projectId: project, arm: "A", card: "EXA-4", reason: "success", childThreadId: "thr_new", planPartRequested: false },
    { timestamp: at(3), projectId: project, arm: "B", card: "EXA-3", planPartRequested: true, reason: "success", childThreadId: "thr_ordinary" },
    { timestamp: at(2), projectId: project, arm: "A", card: "EXA-2", planPartRequested: false, reason: "stale_claim", childThreadId: null, launchKind: "staffed" },
    { timestamp: at(1), projectId: project, arm: "B", card: "EXA-1", planPartRequested: true, reason: "success", childThreadId: "thr_b", launchKind: "staffed", inlineBriefBytes: 30 },
  ]);
  expect(db.prepare("SELECT inlineBriefBytes FROM gate_experiment_events WHERE card = 'EXA-4'").get()).toEqual({ inlineBriefBytes: null });
});
