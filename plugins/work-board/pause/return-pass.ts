import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishCommentsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import { readFactsIfLimited } from "../active-limit/admission";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { errorMessage } from "../shared/errors";
import { drainPauseExpiryNotices } from "./expiry";
import { assessCleared, clearConfirmed, hasReturns, returnQueue } from "./returners";
import { endPauses, pauseMode, recordExpiredManualPause, type PauseEnd, type PauseRow } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
/** How many times one pass reads a session that fails to answer or changes under its own read. */
const CLEAR_READS = 3;

/**
 * Reads the sessions behind the cleared signals again, so a card gets a place in line, or loses its pause, only on what is true now. Work that started again takes the mark away. A read
 * that fails, or a session that changes under it, is read again at once; one that still cannot be settled confirms nothing this time.
 */
async function verifyClearedSignals(bb: BbPluginApi, db: Database, projectId: string): Promise<void> {
  const rows = db.prepare<[string], PauseRow & { cleared_at: string }>("SELECT x.* FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.cleared_at IS NOT NULL").all(projectId);
  for (const row of rows) {
    const linked = db.prepare<[string, string]>("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND live_status NOT IN ('completed','failed')").get(row.task_id, row.thread_id);
    // Only background work can start again on its own; without the link or the pause mode there is no signal left.
    if (row.signal !== "background" || pauseMode(db, projectId) === "off" || !linked) { assessCleared(db, row.id, row.cleared_at, true, () => true); continue; }
    const unchangedFrom = (revision: number) => () => lifecycleRevision(bb, row.thread_id) === revision;
    let settled = false;
    let failure: unknown;
    for (let read = 1; read <= CLEAR_READS && !settled; read++) {
      const current = unchangedFrom(lifecycleRevision(bb, row.thread_id));
      try {
        const [thread] = await bb.sdk.threads.list({ threadIds: [row.thread_id], limit: 1, includeHidden: true });
        const gone = thread ? thread.archivedAt != null || thread.deletedAt != null : await bb.sdk.threads.get({ threadId: row.thread_id }).then((found) => found.archivedAt != null || found.deletedAt != null, (error: unknown) => {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return true;
          throw error;
        });
        if (!current() || (!thread && !gone)) continue;
        settled = true;
        if (!gone && thread!.activity.activeBackgroundCommandCount + thread!.activity.activeBackgroundAgentCount + thread!.activity.activeWorkflowCount > 0) {
          db.prepare<[string]>("UPDATE task_pauses SET cleared_at=NULL WHERE id=?").run(row.id);
        } else assessCleared(db, row.id, row.cleared_at, true, current);
      } catch (error) {
        failure = error;
      }
    }
    if (settled) continue;
    // Unresolved is not ineligible: the card does not return on it, and no new automatic start takes its slot meanwhile.
    assessCleared(db, row.id, row.cleared_at, false, unchangedFrom(lifecycleRevision(bb, row.thread_id)));
    if (failure !== undefined) bb.log.warn(`Cleared signal of ${row.thread_id} could not be checked: ${errorMessage(failure)}`);
  }
}

/** Drops the resume requests whose card has no pause left to end, is archived or moved. */
function dropStaleRequests(db: Database, projectId: string): void {
  db.prepare<[string]>(`DELETE FROM task_pause_resume_requests AS r WHERE r.project_id=? AND (
    NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=r.task_id AND t.project_id=r.project_id AND t.archived_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM task_pauses x WHERE x.task_id=r.task_id AND x.signal IN ('manual','background')))`).run(projectId);
}

/**
 * Ends the ready pauses of one card as far as the limit lets it. They are admitted as one: the card's place in line is the earliest of them, which ending them one by one would lose.
 * For the same reason a card with a clear that is not settled yet waits and comes back whole.
 */
function returnCard(db: Database, taskId: string, now: string, host: Awaited<ReturnType<typeof readFactsIfLimited>>): number {
  const request = db.prepare<[string], { actor: string }>("SELECT actor FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
  const rows = db.prepare<[string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=?").all(taskId);
  const ready = new Map<string, PauseEnd>();
  for (const row of rows) {
    const ordinary = row.signal === "manual" || row.signal === "background";
    if (ordinary && request) ready.set(row.id, { reason: "resume", actor: request.actor });
    else if (ordinary && row.until !== null && row.until <= now) ready.set(row.id, { reason: "expired", actor: "system" });
    else if (row.cleared_at != null && clearConfirmed(db, row.id)) ready.set(row.id, { reason: "signal_cleared", actor: row.thread_id });
    else if (row.cleared_at != null && ordinary) return 0;
  }
  const ends = [...ready.values()];
  const first = ends.find((end) => end.reason !== "signal_cleared") ?? ends[0];
  if (!first) return 0;
  const ended = endPauses(db, taskId, first.reason, first.actor, { each: ready }, undefined, host);
  if (ended) for (const row of rows) if (row.signal === "manual" && row.until !== null && row.until <= now) recordExpiredManualPause(db, row, now);
  return ended;
}

/** Brings back the paused cards of a project that are ready and fit: pending resumes, pauses past their deadline and cleared signals are ended here. The queue starts only after this. */
export async function returnPass(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<void> {
  const db = bb.storage.database();
  if (!hasReturns(db, projectId)) return;
  await verifyClearedSignals(bb, db, projectId);
  const host = await readFactsIfLimited(bb, store, projectId);
  const returned: string[] = [];
  db.transaction(() => {
    dropStaleRequests(db, projectId);
    const now = new Date().toISOString();
    const ready = returnQueue(db, projectId, host.facts, host.verified).waiting.map((card) => card.taskId);
    // A card that takes no new slot is not in that order, and comes back whenever the ordinary rules let it.
    const others = db.prepare<[string, string, string], { task_id: string }>(
      `SELECT task_id FROM task_pause_resume_requests WHERE project_id=?
       UNION SELECT x.task_id FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND (x.cleared_at IS NOT NULL OR (x.signal IN ('manual','background') AND x.until<=?))`).all(projectId, projectId, now);
    for (const taskId of new Set([...ready, ...others.map((row) => row.task_id)])) if (returnCard(db, taskId, now, host)) returned.push(taskId);
  })();
  for (const taskId of returned) { publishTasksChanged(bb, taskId, projectId); publishCommentsChanged(bb, taskId); }
  if (returned.length) void drainPauseExpiryNotices(bb);
}
