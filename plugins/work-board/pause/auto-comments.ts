import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * The two comment bodies the automatic pause wrote per event until it stopped writing them. They stay here so the compact export
 * can recognize an old one exactly, and the manual resume comment keeps using the same text.
 */
export const pausedBody = (reason: string, until: string | null) => `Paused automatically: ${reason}${until ? `, until ${until}` : ""}`;
export const resumedBody = (endReason: string, actor: string, pauseReason: string) => `Resumed: ${endReason.replaceAll("_", " ")} by ${actor} (pause: ${pauseReason})`;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A server-generated comment: nobody's thread, no evidence, no attachment and no row of another table pointing at it. Aliased `c`. */
const GENERATED = `c.kind='system' AND c.author_name='Work Board' AND c.thread_id IS NULL AND c.preset_name IS NULL AND c.evidence IS NULL
  AND NOT EXISTS (SELECT 1 FROM attachments x WHERE x.comment_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM check_answer_outbox x WHERE x.comment_id=c.id)`;

// Historical migration runs before the obsolete tables are removed; keep its original proof criteria.
const HISTORICAL_GENERATED = `${GENERATED}
  AND NOT EXISTS (SELECT 1 FROM check_receipt_verdicts x WHERE x.comment_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM task_review_log x WHERE x.comment_id=c.id)`;

/**
 * Migration: records which existing comments an applied automatic pause event wrote, while pause_log (90 days) still shows it. A comment
 * is seeded only when exactly one automatic event and no manual event can have written its exact body at its exact time, and no other
 * comment is identical to it. Everything else stays unproven and is always exported.
 */
export function seedAutoPauseProof(db: Database): void {
  const events = new Map<string, { auto: number; other: number; event: string; source: string; signal: string }>();
  for (const row of db.prepare<[], { task_id: string; at: string; event: string; source: string | null; signal: string | null; end_reason: string | null; thread_id: string | null; until: string | null; detail: string | null }>(
    "SELECT task_id,at,event,source,signal,end_reason,thread_id,until,detail FROM pause_log WHERE event IN ('start','end') AND applied=1 AND task_id IS NOT NULL").all()) {
    if (row.detail === null) continue;
    const body = row.event === "start" ? (row.source === "auto" ? pausedBody(row.detail, row.until) : null) : row.end_reason !== null && row.thread_id !== null ? resumedBody(row.end_reason, row.thread_id, row.detail) : null;
    if (body === null) continue;
    const key = `${row.task_id}\n${row.at}\n${body}`;
    const entry = events.get(key) ?? { auto: 0, other: 0, event: row.event, source: row.source ?? "", signal: row.signal ?? "" };
    if (row.source === "auto") entry.auto++; else entry.other++;
    events.set(key, entry);
  }
  const historical = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('check_receipt_verdicts','task_review_log')").get() as { n: number };
  const comments = db.prepare<[], { id: string; task_id: string; body: string; created_at: string }>(
    `SELECT c.id,c.task_id,c.body,c.created_at FROM comments c WHERE (c.body LIKE 'Paused automatically: %' OR c.body LIKE 'Resumed: %') AND ${historical.n === 2 ? HISTORICAL_GENERATED : GENERATED}`).all();
  const copies = new Map<string, number>();
  for (const c of comments) { const key = `${c.task_id}\n${c.created_at}\n${c.body}`; copies.set(key, (copies.get(key) ?? 0) + 1); }
  const insert = db.prepare<[string, string, string, string, string, string, string]>("INSERT OR IGNORE INTO auto_pause_comment_proof(comment_id,task_id,created_at,body_sha256,event,source,signal) VALUES (?,?,?,?,?,?,?)");
  for (const c of comments) {
    const key = `${c.task_id}\n${c.created_at}\n${c.body}`;
    const entry = events.get(key);
    if (entry && entry.auto === 1 && entry.other === 0 && copies.get(key) === 1) insert.run(c.id, c.task_id, c.created_at, sha(c.body), entry.event, entry.source, entry.signal);
  }
}

/** The comments of a project the compact export may leave out: each has a stored proof and still is the exact comment the proof describes. One statement. */
export function provenAutoPauseComments(db: Database, projectId: string): Set<string> {
  const rows = db.prepare<[string], { id: string; body: string; body_sha256: string }>(
    `SELECT c.id,c.body,p.body_sha256 FROM auto_pause_comment_proof p
       JOIN comments c ON c.id=p.comment_id AND c.task_id=p.task_id AND c.created_at=p.created_at
       JOIN tasks t ON t.id=c.task_id
      WHERE t.project_id=? AND ${GENERATED}`).all(projectId);
  return new Set(rows.filter(row => sha(row.body) === row.body_sha256).map(row => row.id));
}
