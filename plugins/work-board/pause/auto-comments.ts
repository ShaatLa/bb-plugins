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

/** The comments of a project the compact export may leave out: each has a stored proof and still is the exact comment the proof describes. One statement. */
export function provenAutoPauseComments(db: Database, projectId: string): Set<string> {
  const rows = db.prepare<[string], { id: string; body: string; body_sha256: string }>(
    `SELECT c.id,c.body,p.body_sha256 FROM auto_pause_comment_proof p
       JOIN comments c ON c.id=p.comment_id AND c.task_id=p.task_id AND c.created_at=p.created_at
       JOIN tasks t ON t.id=c.task_id
      WHERE t.project_id=? AND ${GENERATED}`).all(projectId);
  return new Set(rows.filter(row => sha(row.body) === row.body_sha256).map(row => row.id));
}
