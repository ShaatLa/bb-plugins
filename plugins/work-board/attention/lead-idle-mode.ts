/**
 * The stopped-lead kind's mode row and its stops. It shares `attention_modes` and the occurrence ledger with stale-status
 * notices but never their switch: changing one kind leaves the other's rows, occurrences and attempts alone.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { bumpRev, closeOccurrence, type OccurrenceRow } from "./ledger";
import { getModeRow } from "./modes";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const LEAD_IDLE_KIND = "lead-idle";
export const LEAD_IDLE_SIGNAL = "lead_idle";

export interface LeadStop {
  id: string;
  tracker_id: string;
  thread_id: string;
  /** The lead's last completed turn that this mechanism's reminder did not start on its own. */
  turn_key: string;
  manager_due_at: string | null;
  closed_at: string | null;
  closed_reason: string | null;
  created_at: string;
}

export const openStops = (db: Database, trackerId: string): LeadStop[] =>
  db.prepare<[string], LeadStop>("SELECT * FROM lead_idle_stops WHERE tracker_id=? AND closed_at IS NULL ORDER BY created_at, id").all(trackerId);

export const openMembers = (db: Database, stopId: string): OccurrenceRow[] =>
  db.prepare<[string], OccurrenceRow>("SELECT * FROM manager_attention WHERE stop_id=? AND cleared_at IS NULL ORDER BY task_key").all(stopId);

/**
 * Take a card out of every notice it is named in. A claimed send is dropped at once; a queued or unsettled one is marked
 * pending, and the delivery service deletes its standalone queued row.
 */
function withdrawItem(db: Database, occurrenceId: string, reason: string): void {
  const attempts = db.prepare<[string], { attempt_id: string; outcome: string }>(
    "SELECT a.attempt_id, a.outcome FROM attention_attempts a JOIN attention_attempt_items i ON i.attempt_id=a.attempt_id WHERE i.occurrence_id=? AND a.outcome IN ('claimed','sending','appended','queued','unknown')",
  ).all(occurrenceId);
  for (const attempt of attempts)
    db.prepare<[string, string, string, string, string]>("INSERT OR IGNORE INTO attention_withdrawals(attempt_id, occurrence_id, state, at, reason) VALUES (?, ?, ?, ?, ?)")
      .run(attempt.attempt_id, occurrenceId, attempt.outcome === "claimed" ? "done" : "pending", new Date().toISOString(), reason);
}

/** Take a whole queued or unsettled notice back; its cards stay in their stop, which still owes it. */
export function withdrawAttempt(db: Database, attemptId: string, reason: string): void {
  db.prepare<[string, string, string]>(
    "INSERT OR IGNORE INTO attention_withdrawals(attempt_id, occurrence_id, state, at, reason) SELECT attempt_id, occurrence_id, 'pending', ?, ? FROM attention_attempt_items WHERE attempt_id=?",
  ).run(new Date().toISOString(), reason, attemptId);
}

export function closeMember(db: Database, occurrence: OccurrenceRow, reason: string): void {
  withdrawItem(db, occurrence.id, reason);
  closeOccurrence(db, occurrence, reason);
}

/** End a stop: its cards close, its undelivered notices are withdrawn, and a later stop starts fresh. */
export function closeStop(db: Database, stop: Pick<LeadStop, "id" | "tracker_id">, reason: string): void {
  for (const member of openMembers(db, stop.id)) closeMember(db, member, reason);
  db.prepare<[string, string, string]>("UPDATE lead_idle_stops SET closed_at=?, closed_reason=? WHERE id=? AND closed_at IS NULL").run(new Date().toISOString(), reason, stop.id);
  bumpRev(db, stop.tracker_id);
}

/**
 * Bring the kind's mode row in line with the project's switch. Turning it on, or seeing the project for the first time
 * after an install, records the moment observation starts, so leads that stopped long ago get a fresh grace period.
 */
export function syncLeadMode(db: Database, trackerId: string): { live: boolean; since: number } {
  return db.transaction(() => {
    const project = db.prepare<[string], { notices: string }>("SELECT lead_idle_notices AS notices FROM projects WHERE id=?").get(trackerId);
    if (!project) return { live: false, since: 0 };
    const row = getModeRow(db, trackerId, LEAD_IDLE_KIND);
    const want = project.notices === "on" ? "live" : "off";
    const have = row.effective_mode === "live" ? "live" : "off";
    let changedAt = row.changed_at;
    if (want !== have) {
      db.prepare<[string, string]>("INSERT OR IGNORE INTO attention_modes(tracker_id, kind) VALUES (?, ?)").run(trackerId, LEAD_IDLE_KIND);
      for (const stop of openStops(db, trackerId)) closeStop(db, stop, "mode off");
      changedAt = new Date().toISOString();
      db.prepare<[string, number, string, string, string, string]>("UPDATE attention_modes SET effective_mode=?, effective_generation=?, changed_at=?, previous_mode=? WHERE tracker_id=? AND kind=?")
        .run(want, row.effective_generation + 1, changedAt, row.effective_mode, trackerId, LEAD_IDLE_KIND);
    }
    return { live: want === "live", since: changedAt ? Date.parse(changedAt) : Date.now() };
  })();
}
