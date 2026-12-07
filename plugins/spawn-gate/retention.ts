import { setImmediate } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const DAY_MS = 86_400_000;
const BATCH_SIZE = 500;
const rawTables = [
  "gate_refusal_events",
  "gate_pace_readings",
  "gate_pace_decisions",
  "gate_pace_notices",
  "gate_selection_events",
  "gate_role_grant_events",
  "gate_experiment_events",
];

export function createRetention(
  bb: BbPluginApi,
  db: ReturnType<BbPluginApi["storage"]["database"]>,
  expireTokens: (now: number, limit: number) => number,
  invalidateReports: (projects: Set<string>) => void,
) {
  const sources = [
    ...rawTables.map(table => ({ table, date: "timestamp" })),
    { table: "gate_daily_metrics", date: "day" },
    { table: "gate_experiment_daily", date: "day" },
  ].map(({ table, date }) => ({
    table, date,
    prune: db.prepare<[string, number], { projectId: string }>(`
      DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE ${date} < ? ORDER BY ${date}, rowid LIMIT ?
      ) RETURNING projectId`),
  }));
  db.exec(`CREATE TABLE IF NOT EXISTS gate_retention_status (
    id INTEGER PRIMARY KEY CHECK (id = 1), last_success_at TEXT NOT NULL,
    raw_cutoff TEXT NOT NULL, daily_cutoff TEXT NOT NULL, deleted TEXT NOT NULL,
    admissions_kept INTEGER NOT NULL
  );`);
  const save = db.prepare(`INSERT OR REPLACE INTO gate_retention_status VALUES (1, ?, ?, ?, ?, ?)`);
  const admissions = db.prepare<[], { count: number }>("SELECT count(*) AS count FROM admissions");
  let running = false;
  let disposed = false;

  const run = async (now = Date.now()) => {
    if (running || disposed) return;
    running = true;
    const rawCutoff = new Date(now - 30 * DAY_MS).toISOString();
    const dailyCutoff = new Date(now - 179 * DAY_MS).toISOString().slice(0, 10);
    const deleted: Record<string, number> = {};
    const projects = new Set<string>();
    try {
      for (const { table, date, prune } of sources) {
        const cutoff = date === "day" ? dailyCutoff : rawCutoff;
        deleted[table] = 0;
        while (!disposed) {
          const rows = prune.all(cutoff, BATCH_SIZE);
          deleted[table] += rows.length;
          for (const { projectId } of rows) projects.add(projectId);
          if (rows.length < BATCH_SIZE) break;
          await setImmediate();
        }
      }
      while (!disposed) {
        const count = expireTokens(now, BATCH_SIZE);
        deleted.tokens = (deleted.tokens ?? 0) + count;
        if (count < BATCH_SIZE) break;
        await setImmediate();
      }
      if (disposed) return;
      const admissionsKept = admissions.get()?.count ?? 0;
      const finishedAt = new Date().toISOString();
      save.run(finishedAt, rawCutoff, dailyCutoff, JSON.stringify(deleted), admissionsKept);
      bb.log.info(`Spawn Gate retention completed: ${JSON.stringify({ finishedAt, rawCutoff, dailyCutoff, deleted, admissionsKept })}`);
    } catch (error) {
      bb.log.warn(`Spawn Gate retention failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
      if (!disposed) invalidateReports(projects);
    }
  };

  return {
    run,
    schedule() {
      const firstPass = setTimeout(() => void run(), 0);
      const dailyPass = setInterval(() => void run(), DAY_MS);
      firstPass.unref();
      dailyPass.unref();
      bb.onDispose(() => {
        disposed = true;
        clearTimeout(firstPass);
        clearInterval(dailyPass);
      });
    },
  };
}
