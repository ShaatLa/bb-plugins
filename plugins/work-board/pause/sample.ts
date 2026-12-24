import { workerAttachmentSql } from "../activity/qualification";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { inPilotScope, projectPolicies } from "../attention/observe";
import { UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { isDoneIn } from "../db/status-sql";
import { planningStatusOf } from "../shared/workflow-policy";
import { livePauseSql } from "./live";

/** A run marker records even a project with no cards, so the report can measure outages. */
export function samplePauses(bb: BbPluginApi, nowMs = Date.now()): void {
  const db = bb.storage.database();
  const now = new Date(nowMs).toISOString();
  const projects = db.prepare<[], { project_id: string; mode: string }>("SELECT project_id,mode FROM pause_modes WHERE mode IN ('ab','on')").all(); // a stored `ab` is read as on
  db.transaction(() => {
    const policies = projectPolicies(db);
    for (const project of projects) {
      const policy = policies.get(project.project_id)!;
      const previous = db.prepare<[string], { at: string }>("SELECT at FROM pause_sample_runs WHERE project_id=? ORDER BY at DESC LIMIT 1").get(project.project_id)?.at;
      db.prepare<[string, string]>("INSERT OR IGNORE INTO pause_sample_runs(project_id,at) VALUES (?,?)").run(project.project_id, now);
      const projectRow = db.prepare<[string], { statuses: string | null; workflow_policy: string | null }>("SELECT statuses,workflow_policy FROM projects WHERE id=?").get(project.project_id)!;
      const planning = planningStatusOf({ statuses: projectRow.statuses ? JSON.parse(projectRow.statuses) : null, workflowPolicy: projectRow.workflow_policy ? JSON.parse(projectRow.workflow_policy) : null });
      // Sampling needs only pause and scope facts, not the PR, outcome and queue diagnostics in staleRows.
      const cards = db.prepare<[string, string], { id: string; status: string; ongoing: number; held: number; waiting_owner: number; paused: number }>(`
        SELECT t.id, t.status,
          EXISTS(SELECT 1 FROM task_labels tl JOIN labels l ON l.id=tl.label_id WHERE tl.task_id=t.id AND l.name='ongoing' AND t.type='epic') AS ongoing,
          EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocking_task_id WHERE d.task_id=t.id AND NOT ${isDoneIn("b")}) AS held,
          EXISTS(SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${UNANSWERED_QUESTION}) AS waiting_owner,
          EXISTS(SELECT 1 FROM task_pauses x WHERE x.task_id=t.id AND x.applied=1 AND x.signal IN ('manual','background') AND ${livePauseSql("x")}) AS paused
        FROM tasks t WHERE t.project_id=? AND t.archived_at IS NULL ORDER BY t.id`).all(now, project.project_id);
      for (const card of cards) {
        if (!inPilotScope(policy, card.status) && card.status !== planning) continue;
        const prior = db.prepare<[string, string], { status: string }>("SELECT status FROM pause_samples WHERE project_id=? AND task_id=? ORDER BY at DESC LIMIT 1").get(project.project_id, card.id);
        const cutoff = previous ?? now;
        const working = db.prepare<[string, string], { found: number }>(`SELECT 1 AS found FROM task_threads WHERE task_id=? AND ${workerAttachmentSql("task_threads")}
          AND (live_status IN ('starting','working') OR last_working_at>?) LIMIT 1`).get(card.id, cutoff);
        const comment = db.prepare<[string, string], { found: number }>("SELECT 1 AS found FROM comments WHERE task_id=? AND kind IN ('agent','user') AND created_at>? LIMIT 1").get(card.id, cutoff);
        const worked = Boolean(working || comment || (prior && prior.status !== card.status));
        db.prepare<(string | number)[]>("INSERT OR IGNORE INTO pause_samples(at,project_id,task_id,arm,status,in_scope,held,waiting_owner,paused,worked) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .run(now, project.project_id, card.id, 'auto', card.status, inPilotScope(policy, card.status) && !card.held && !card.ongoing ? 1 : 0, card.held, card.waiting_owner, card.paused, worked ? 1 : 0);
      }
    }
    const cutoff = new Date(nowMs - 30 * 86400_000).toISOString();
    db.prepare<[string]>("DELETE FROM pause_samples WHERE at<?").run(cutoff);
    db.prepare<[string]>("DELETE FROM pause_sample_runs WHERE at<?").run(cutoff);
    db.prepare<[string]>("DELETE FROM pause_log WHERE at<?").run(new Date(nowMs - 90 * 86400_000).toISOString());
  })();
}
