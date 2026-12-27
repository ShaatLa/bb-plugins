import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { SlotHolder } from "./occupancy";
import { OVER_LIMIT_ACTOR } from "../shared/active-limit";
import { EXISTING_SLOT_CAUSE, getLimit, OVER_LIMIT_PATH_HOLDER, OVER_LIMIT_PATH_NO_SLOT, OVER_LIMIT_PATH_UNVERIFIED, OVER_LIMIT_START_PATH, OVER_LIMIT_RESUME_PATH, START_QUEUE_PATH } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Where a card's current slot came from: the recorded event, with its time. Null when no single recorded event explains it. */
export interface SlotOrigin { path: string; at: string; cause: string }

const ACQUIRING = "('admitted','resumed')";

/** What the records show for one card inside the window between two reads. */
interface Window { acquiring: SlotOrigin[]; answers: SlotOrigin[]; changed: boolean; leadBefore: boolean }

function windowOf(db: Database, projectId: string, taskId: string, from: string, to: string, reasons: readonly string[]): Window {
  const count = (sql: string, ...args: string[]) => (db.prepare<string[], { n: number }>(sql).get(...args)?.n ?? 0) > 0;
  /**
   * An owner-app exception gave the card its lead slot at its time. It explains the hold now only while that hold has run on uninterrupted: the lead still holds it, and no pause started or ended on the card since.
   * A pause can release the slot and work or a resume take one again between two reads, and then the exception is history (the menu still dates it), not where this hold came from.
   */
  const pausedSince = (at: string) => count("SELECT COUNT(*) AS n FROM pause_log WHERE task_id=? AND event IN ('start','end') AND at>=?", taskId, at) || count("SELECT COUNT(*) AS n FROM task_pauses WHERE task_id=? AND started_at>=?", taskId, at);
  const acquiring = db.prepare<[string, string, string, string, string, string, string, string, string], { at: string; path: string; cause: string; actor: string }>(`SELECT at, path, cause, actor FROM active_card_audit WHERE task_id=? AND project_id=? AND outcome IN ${ACQUIRING} AND instr(cause, ?)=0 AND path<>? AND NOT (actor=? AND path IN (?,?)) AND at>=? AND at<=? ORDER BY id`).all(taskId, projectId, EXISTING_SLOT_CAUSE, START_QUEUE_PATH, OVER_LIMIT_ACTOR, OVER_LIMIT_PATH_NO_SLOT, OVER_LIMIT_PATH_UNVERIFIED, from, to)
    .filter((entry) => entry.actor !== OVER_LIMIT_ACTOR || entry.path === OVER_LIMIT_START_PATH || entry.path === OVER_LIMIT_RESUME_PATH || (entry.path === OVER_LIMIT_PATH_HOLDER && reasons.includes("lead") && !pausedSince(entry.at)))
    .map((entry) => ({ path: entry.path, at: entry.at, cause: entry.cause }));
  const answered = "(COALESCE(json_array_length(q.payload,'$.selectedOptionIds'),0)>0 OR COALESCE(json_extract(q.payload,'$.answerText'),'')<>'')";
  const live = "json_extract(q.payload,'$.supersededBy') IS NULL AND json_extract(q.payload,'$.withdrawnAt') IS NULL";
  // Only an answer to a question that was already open at the previous read can have released the card at that read and given the slot back now.
  // A verified Oracle answer (the route that recorded it agrees with the saved revision) is named as such; its cause is neutral about who decided.
  const answers = db.prepare<[string, string, string, string], { at: string; oracle: number }>(
    `SELECT json_extract(q.payload,'$.updatedAt') AS at, (json_extract(q.payload,'$.answeredBy') IN ('Oracle','UI Oracle') AND EXISTS (SELECT 1 FROM oracle_routes r WHERE r.question_id=q.id AND r.answered_revision=json_extract(q.payload,'$.revision'))) AS oracle
     FROM task_questions q WHERE q.task_id=? AND ${live} AND ${answered} AND json_extract(q.payload,'$.updatedAt')>=? AND json_extract(q.payload,'$.updatedAt')<=? AND json_extract(q.payload,'$.createdAt')<?`)
    .all(taskId, from, to, from).map((answer) => answer.oracle
      ? { path: "Oracle answer", at: answer.at, cause: "the question the card was waiting on was answered, so it counts again; no admission is involved" }
      : { path: "owner answer", at: answer.at, cause: "the owner answered the question the card was waiting on, so it counts again; no admission is involved" });
  // Anything else that can release or hand over a slot between two reads: a pause start or end, a question opened, a new lead. (An answer to an older question is read as `answers`.)
  const changed = count("SELECT COUNT(*) AS n FROM pause_log WHERE task_id=? AND event IN ('start','end') AND at>=? AND at<=?", taskId, from, to)
    || count("SELECT COUNT(*) AS n FROM task_questions q WHERE q.task_id=? AND json_extract(q.payload,'$.createdAt')>=? AND json_extract(q.payload,'$.createdAt')<=?", taskId, from, to)
    || count("SELECT COUNT(*) AS n FROM lead_tenure WHERE task_id=? AND started_at>=? AND started_at<=?", taskId, from, to);
  const leadBefore = count("SELECT COUNT(*) AS n FROM lead_tenure WHERE task_id=? AND started_at<?", taskId, from);
  return { acquiring, answers, changed, leadBefore };
}

/**
 * Matches each holder with the event that gave it its slot, never with an older launch. The holders are watched between reads (the sweep and the menu): a card that is new since
 * the last read took its slot inside that window, and the origin is the one admission-trail entry (an admission, a return without admission, an attach over the limit) recorded in it.
 * An owner's answer is the origin only when nothing else explains the slot: the card was open on a question at the previous read, the lead was already there, the card has no reason to
 * hold besides its lead, and no pause, question or lead change happened in the window. A card that was a holder at the previous read keeps its origin only if the window shows no event that
 * could have released and re-taken the slot; a new admission-trail entry replaces it, anything ambiguous leaves it unknown ("path unknown"). Only a verified read of the host is used: an
 * unverified one could drop a card and bring it back as new. Local to this machine; nothing here is exported.
 */
export function observeHolds(db: Database, projectId: string, holders: readonly SlotHolder[], verified: boolean, nowIso = new Date().toISOString()): Map<string, SlotOrigin | null> {
  const origins = new Map<string, SlotOrigin | null>();
  const state = getLimit(db, projectId);
  const read = db.prepare<[string], { holds_read_at: string | null }>("SELECT holds_read_at FROM project_active_card_limits WHERE project_id=?").get(projectId);
  const rows = new Map(db.prepare<[string], { task_id: string; origin_path: string | null; origin_at: string | null; origin_cause: string | null }>("SELECT task_id, origin_path, origin_at, origin_cause FROM active_card_holds WHERE project_id=?").all(projectId).map((row) => [row.task_id, row] as const));
  const of = (row?: { origin_path: string | null; origin_at: string | null; origin_cause: string | null }): SlotOrigin | null => row?.origin_path ? { path: row.origin_path, at: row.origin_at ?? "", cause: row.origin_cause ?? "" } : null;
  if (state.limit === null || !read || !verified) { for (const holder of holders) origins.set(holder.taskId, of(rows.get(holder.taskId))); return origins; }
  const previous = read.holds_read_at;
  const store = (taskId: string, origin: SlotOrigin | null) => db.prepare<(string | null)[]>("UPDATE active_card_holds SET origin_path=?, origin_at=?, origin_cause=? WHERE project_id=? AND task_id=?").run(origin?.path ?? null, origin?.at ?? null, origin?.cause ?? null, projectId, taskId);
  db.transaction(() => {
    const now = new Set(holders.map((holder) => holder.taskId));
    for (const taskId of rows.keys()) if (!now.has(taskId)) db.prepare<[string, string]>("DELETE FROM active_card_holds WHERE project_id=? AND task_id=?").run(projectId, taskId);
    for (const holder of holders) {
      const window = previous ? windowOf(db, projectId, holder.taskId, previous, nowIso, holder.reasons) : null;
      if (rows.has(holder.taskId)) {
        let origin = of(rows.get(holder.taskId));
        if (window && window.acquiring.length) origin = window.acquiring.length === 1 ? window.acquiring[0]! : null;
        else if (window?.changed || (window && window.answers.length)) origin = null;
        if (JSON.stringify(origin) !== JSON.stringify(of(rows.get(holder.taskId)))) store(holder.taskId, origin);
        origins.set(holder.taskId, origin);
        continue;
      }
      let origin: SlotOrigin | null = null;
      if (window) {
        const alone = window.acquiring.length === 0 && window.answers.length === 1 && !window.changed && window.leadBefore && holder.reasons.length === 1 && holder.reasons[0] === "lead";
        if (window.acquiring.length === 1 && window.answers.length === 0) origin = window.acquiring[0]!;
        else if (alone) origin = window.answers[0]!;
      }
      db.prepare<(string | null)[]>("INSERT INTO active_card_holds(project_id, task_id, since, origin_path, origin_at, origin_cause) VALUES (?,?,?,?,?,?)").run(projectId, holder.taskId, nowIso, origin?.path ?? null, origin?.at ?? null, origin?.cause ?? null);
      origins.set(holder.taskId, origin);
    }
    db.prepare<[string, string]>("UPDATE project_active_card_limits SET holds_read_at=? WHERE project_id=?").run(nowIso, projectId);
  })();
  return origins;
}
