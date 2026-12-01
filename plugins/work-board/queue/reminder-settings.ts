import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const REMINDER_REPEAT_KEY = "queueReminderRepeat";
export const REMINDER_INTERVAL_KEY = "queueReminderIntervalMinutes";
export const REMINDER_INTERVAL = { default: 120, min: 30, max: 1440 } as const;
export const REMINDER_KEYS = [REMINDER_REPEAT_KEY, REMINDER_INTERVAL_KEY] as const;

export interface ReminderSettings { repeat: boolean; intervalMinutes: number }

/** Repeating reminders are off, with a 120-minute interval, until the project says otherwise; a project with no row is off. */
export function reminderSettings(db: Database, projectId: string): ReminderSettings {
  const row = db.prepare<[string], { repeat: number; interval_minutes: number }>("SELECT repeat, interval_minutes FROM queue_reminder_settings WHERE project_id=?").get(projectId);
  return { repeat: row?.repeat === 1, intervalMinutes: row?.interval_minutes ?? REMINDER_INTERVAL.default };
}
export const repeatOn = (db: Database, projectId: string) => reminderSettings(db, projectId).repeat;

/** The idle episode of the project, if one is open. */
export const episodeOf = (db: Database, projectId: string) => db.prepare<[string], { episode_id: string | null; started_at: string; anchor_at: string | null; observed_at: string | null; observed_heads: string | null }>("SELECT episode_id, started_at, anchor_at, observed_at, observed_heads FROM queue_idle_episodes WHERE project_id=?").get(projectId);

/**
 * Ends the project's idle episode and cancels the digest that was not yet written to a session. A digest that may have been written
 * (`sending`, `unknown`) stays: it suppresses a replacement until it is reconciled. Returns the canceled digests.
 */
export function endEpisode(db: Database, projectId: string): { digest_id: string; cause: string; detail: string }[] {
  return db.transaction(() => {
    db.prepare<[string]>("DELETE FROM queue_idle_episodes WHERE project_id=?").run(projectId);
    const unsent = db.prepare<[string], { digest_id: string; cause: string; detail: string }>("SELECT digest_id, cause, detail FROM queue_digests WHERE project_id=? AND state IN ('pending','failed_on_card')").all(projectId);
    db.prepare<[string]>("UPDATE queue_digests SET state='canceled', next_at=NULL WHERE project_id=? AND state IN ('pending','failed_on_card')").run(projectId);
    return unsent;
  })();
}

const parseRepeat = (value: unknown): boolean => {
  if (value === true || value === "true" || value === "on") return true;
  if (value === false || value === "false" || value === "off" || value === null || value === undefined) return false;
  throw new Error(`${REMINDER_REPEAT_KEY} is true or false`);
};

/**
 * Turns the repeat on or off, one column only. Turning it on retires the per-stay reminders not yet written (the digest replaces them; a
 * reminder already queued in a session is withdrawn by the pre-turn gate); turning it off ends the episode and its unsent digest.
 */
export function setReminderRepeat(db: Database, projectId: string, value: unknown): boolean {
  const next = parseRepeat(value);
  return db.transaction(() => {
    const before = repeatOn(db, projectId);
    db.prepare<[string, number]>("INSERT INTO queue_reminder_settings(project_id, repeat) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET repeat=excluded.repeat").run(projectId, next ? 1 : 0);
    // Only a row never written is retired (and marked so): a delivered one (sent, sending, unknown, on a card) keeps its stay reminded.
    if (next && !before) db.prepare<[string]>("UPDATE task_start_reminders SET state='canceled', last_error='retired when queue reminders began to repeat' WHERE project_id=? AND state IN ('pending','failed_on_card')").run(projectId);
    if (!next && before) endEpisode(db, projectId);
    return next;
  })();
}

/** The interval in minutes, 30 to 1440; an empty value restores the default. Only this column is written. */
export function setReminderInterval(db: Database, projectId: string, value: unknown): number {
  const raw = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  const minutes = raw === null || raw === undefined || raw === "" ? REMINDER_INTERVAL.default : raw;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < REMINDER_INTERVAL.min || minutes > REMINDER_INTERVAL.max)
    throw new Error(`${REMINDER_INTERVAL_KEY} is a whole number of minutes from ${REMINDER_INTERVAL.min} to ${REMINDER_INTERVAL.max}`);
  db.prepare<[string, number]>("INSERT INTO queue_reminder_settings(project_id, interval_minutes) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET interval_minutes=excluded.interval_minutes").run(projectId, minutes);
  return minutes;
}
