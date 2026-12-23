import type { Database } from "better-sqlite3";

const DAY_MS = 86_400_000;
const SHORT_LIVED_MS = 24 * 3_600_000;
/** Longer than any push may take. */
const PUSH_SETTLE_MS = 60_000;

export type PruneOptions = { rawRetentionDays: number; rollupRetentionDays: number; now: number };

/** Deletes expired rows (raw, hourly, short-lived join tables), returns space to the file, and reports the row count. */
export function prune(db: Database, { rawRetentionDays, rollupRetentionDays, now }: PruneOptions): number {
  const shortCutoff = now - SHORT_LIVED_MS;
  const run = (sql: string, cutoff: number) => db.prepare(sql).run(cutoff).changes;
  const deleted = db.transaction(() =>
    run(`DELETE FROM usage_raw WHERE ts < ?`, now - rawRetentionDays * DAY_MS) +
    // Replay guard for compaction effects; it lives as long as the raw rows it deduplicates.
    run(`DELETE FROM compaction_seen WHERE at < ?`, now - rawRetentionDays * DAY_MS) +
    run(`DELETE FROM usage_hourly WHERE hour < ?`, now - rollupRetentionDays * DAY_MS) +
    run(`DELETE FROM requests WHERE at < ?`, shortCutoff) +
    // ext_pending is not pruned here: ingest/ext.ts deletes an entry only after its row is durable.
    run(`DELETE FROM bb_candidate WHERE ts < ?`, shortCutoff) +
    // Spared: what a push in flight carries, and what a retry would carry (the latest record of each reason still held).
    db.prepare(`DELETE FROM alert_log WHERE at < ? AND carried_at <= ? AND id NOT IN (
      SELECT MAX(l.id) FROM alert_log l
      JOIN alert_episode e ON e.id = l.episode_id AND e.delivery = 'pending'
      JOIN alert_latch a ON a.thread_id = l.thread_id AND a.criterion = l.criterion
      GROUP BY l.episode_id, l.criterion)`).run(now - rollupRetentionDays * DAY_MS, now - PUSH_SETTLE_MS).changes +
    run(`DELETE FROM alert_episode WHERE closed_at > 0 AND closed_at < ?`, now - rollupRetentionDays * DAY_MS),
  )();
  db.pragma("incremental_vacuum");
  return deleted;
}

const COUNTED_TABLES = [
  "usage_raw", "usage_hourly", "thread_tokens", "threads", "turns", "requests", "compactions", "compaction_effect",
  "file_cursor", "ext_pending", "bb_candidate",
] as const;

export type DiskStats = { bytes: number; pages: number; freePages: number; rows: Record<string, number> };

export function diskStats(db: Database): DiskStats {
  const pages = db.pragma("page_count", { simple: true }) as number;
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  const freePages = db.pragma("freelist_count", { simple: true }) as number;
  const rows: Record<string, number> = {};
  for (const table of COUNTED_TABLES) {
    rows[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  return { bytes: pages * pageSize, pages, freePages, rows };
}
