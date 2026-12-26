/** The notices' ledger: an occurrence per card a notice is about, and the delivery attempts that name it. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const ACCEPTED_SQL = "'appended', 'queued', 'inline'";

export interface OccurrenceRow {
  id: string;
  tracker_id: string;
  task_id: string;
  task_key: string;
  kind: string;
  signal: string;
  first_seen_at: string;
  eligible_at: string;
  cleared_at: string | null;
  retired_reason: string | null;
  created_rev: number;
  rev: number;
}

export function currentRev(db: Database, trackerId: string): number {
  return db.prepare<[string], { rev: number }>("SELECT rev FROM attention_rev WHERE tracker_id=?").get(trackerId)?.rev ?? 0;
}

/** Every change to an occurrence or attempt takes the next revision of its tracker. */
export function bumpRev(db: Database, trackerId: string): number {
  db.prepare<[string]>("INSERT INTO attention_rev(tracker_id, rev) VALUES (?, 1) ON CONFLICT(tracker_id) DO UPDATE SET rev = rev + 1").run(trackerId);
  return currentRev(db, trackerId);
}

/** Close an occurrence; one without an accepted attempt also retires, so it never acknowledges a later recurrence. */
export function closeOccurrence(db: Database, occurrence: Pick<OccurrenceRow, "id" | "tracker_id">, reason: string): void {
  const accepted = db.prepare<[string]>(`SELECT 1 FROM attention_attempt_items i JOIN attention_attempts a ON a.attempt_id=i.attempt_id WHERE i.occurrence_id=? AND a.outcome IN (${ACCEPTED_SQL}) LIMIT 1`).get(occurrence.id);
  db.prepare<[string, string | null, number, string]>("UPDATE manager_attention SET cleared_at=?, retired_reason=?, rev=? WHERE id=? AND cleared_at IS NULL")
    .run(new Date().toISOString(), accepted ? null : reason, bumpRev(db, occurrence.tracker_id), occurrence.id);
}

/** A deleted card has no later observation to clear its occurrences, so they close with it. */
export function closeTaskOccurrences(db: Database, taskId: string, reason: string): void {
  for (const occurrence of db.prepare<[string], OccurrenceRow>("SELECT * FROM manager_attention WHERE task_id=? AND cleared_at IS NULL").all(taskId))
    closeOccurrence(db, occurrence, reason);
}
