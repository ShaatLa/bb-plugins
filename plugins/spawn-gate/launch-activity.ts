import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Flights = { queued: number; active: number; unsaved: number };

/**
 * What the gate knows about session starts in each project, for `activity`. It keeps no brief, token or thread ID.
 * A spawn's open row is deleted only when `threads.spawn` returns the thread, or by `clear` on a person's or
 * agent's word: a thrown error, a reload or an expired admission does not prove that the host created no session.
 */
export function createLaunchActivity(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  db.exec(`CREATE TABLE IF NOT EXISTS gate_activity (project TEXT PRIMARY KEY, confirmed_at INTEGER, dispatched_at INTEGER);
    CREATE TABLE IF NOT EXISTS gate_open_spawns (project TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, id));
    CREATE INDEX IF NOT EXISTS gate_tokens_project_expires ON tokens(project, expires);`);
  const activatedAt = Date.now();
  const readActivity = db.prepare<[string], { confirmed_at: number | null; dispatched_at: number | null }>(
    "SELECT confirmed_at, dispatched_at FROM gate_activity WHERE project = ?");
  const readOpen = db.prepare<[string], { at: number | null }>("SELECT min(at) AS at FROM gate_open_spawns WHERE project = ?");
  const listOpen = db.prepare<[string], { id: string; at: number }>("SELECT id, at FROM gate_open_spawns WHERE project = ?");
  const removeOpen = db.prepare("DELETE FROM gate_open_spawns WHERE project = ? AND id = ?");
  const readAdmission = db.prepare<[string, number]>("SELECT 1 FROM tokens WHERE project = ? AND expires > ? LIMIT 1");
  const open = db.prepare("INSERT INTO gate_open_spawns VALUES (?, ?, ?)");
  const setDispatched = db.prepare(`INSERT INTO gate_activity (project, dispatched_at) VALUES (?, ?)
    ON CONFLICT (project) DO UPDATE SET dispatched_at = excluded.dispatched_at`);
  const confirmOn = (connection: typeof db, project: string, id: string) => connection.transaction(() => {
    connection.prepare("DELETE FROM gate_open_spawns WHERE project = ? AND id = ?").run(project, id);
    connection.prepare(`INSERT INTO gate_activity (project, confirmed_at) VALUES (?, ?)
      ON CONFLICT (project) DO UPDATE SET confirmed_at = excluded.confirmed_at`).run(project, Date.now());
  })();
  // A reload closes this activation's database while a spawn can still be running. Its late return is saved
  // in the same file through the host's own driver.
  const confirm = (project: string, id: string) => {
    if (db.open) return confirmOn(db, project, id);
    const Database = db.constructor as new (path: string, options: { fileMustExist: boolean }) => typeof db;
    const late = new Database(db.name, { fileMustExist: true });
    try { confirmOn(late, project, id); }
    finally { late.close(); }
  };
  const projects = new Map<string, Flights>();
  const failedAt = new Map<string, number>();
  // Spawns that this activation still awaits.
  const running = new Set<string>();
  const flights = (project: string) => {
    let value = projects.get(project);
    if (!value) projects.set(project, value = { queued: 0, active: 0, unsaved: 0 });
    return value;
  };
  // Recording never changes a launch or the dispatch hook's answer. A lost write shows as `unknown`.
  const write = (project: string, record: () => void) => {
    try { record(); return true; }
    catch {
      failedAt.set(project, Date.now());
      bb.log.warn("Could not record launch activity");
      return false;
    }
  };
  return {
    /** A start request that is not a dry run: queued until `run`, then active until `done`. */
    request(project: string) {
      const counts = flights(project);
      let phase: "queued" | "active" = "queued";
      counts.queued++;
      return {
        run() { counts.queued--; counts.active++; phase = "active"; },
        done() { counts[phase]--; },
      };
    },
    /** Call right before `threads.spawn`, then `confirmed` after it returns the thread or `threw` after it throws. */
    spawning(project: string) {
      const id = randomUUID(), counts = flights(project);
      const saved = write(project, () => open.run(project, id, Date.now()));
      // Without its row, an unclear spawn stays open in memory until this activation ends.
      if (!saved) counts.unsaved++;
      running.add(id);
      return {
        confirmed() {
          running.delete(id);
          write(project, () => confirm(project, id));
          if (!saved) counts.unsaved--;
        },
        threw() { running.delete(id); },
      };
    },
    /** Removes the open rows that this activation does not await and returns their times, oldest first. */
    clear(project: string) {
      return db.transaction(() => listOpen.all(project).filter(row => !running.has(row.id)).sort((a, b) => a.at - b.at).map(row => {
        removeOpen.run(project, row.id);
        return new Date(row.at).toISOString();
      }))();
    },
    /** The gate let a first dispatch proceed. The host can still refuse it, so this confirms nothing. */
    dispatched(project: string) {
      write(project, () => setDispatched.run(project, Date.now()));
    },
    read(projectId: string, windowMs: number, gateEnabled: boolean) {
      const now = Date.now(), since = now - windowMs;
      const { queued, active, unsaved } = projects.get(projectId) ?? { queued: 0, active: 0, unsaved: 0 };
      let row: ReturnType<typeof readActivity.get>, openSpawn = unsaved > 0, oldestOpen: number | null = null, admission = false, readFailed = false;
      try {
        row = readActivity.get(projectId);
        oldestOpen = readOpen.get(projectId)?.at ?? null;
        openSpawn = oldestOpen !== null || openSpawn;
        // With the gate off, an unused admission blocks no start and nothing will consume it.
        admission = gateEnabled && readAdmission.get(projectId, now) !== undefined;
      } catch {
        readFailed = true;
      }
      const recent = (at: number | null | undefined) => typeof at === "number" && at >= since;
      const confirmedAt = row?.confirmed_at ?? null;
      const busy = queued ? "queued" : active ? "active" : recent(confirmedAt) ? "recent_start" : null;
      const unknown = activatedAt > since ? "history_incomplete"
        : recent(row?.dispatched_at) ? "external_dispatch"
        : openSpawn ? "open_spawn"
        : admission ? "unused_admission"
        : readFailed || recent(failedAt.get(projectId)) ? "observation_failed" : null;
      return {
        projectId,
        observedAt: new Date(now).toISOString(),
        since: new Date(since).toISOString(),
        queued,
        active,
        lastConfirmedStartAt: confirmedAt === null ? null : new Date(confirmedAt).toISOString(),
        state: busy ? "busy" as const : unknown ? "unknown" as const : "idle" as const,
        reason: busy ?? unknown ?? "no_activity",
        ...(!busy && unknown === "open_spawn" && oldestOpen !== null ? { oldestOpenSpawnAt: new Date(oldestOpen).toISOString() } : {}),
      };
    },
  };
}

export type LaunchActivity = ReturnType<typeof createLaunchActivity>;
