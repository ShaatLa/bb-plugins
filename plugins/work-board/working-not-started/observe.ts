import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activityService } from "../activity";
import type { TasksApiStore } from "../api";
import { isClosedIn, notStartedSql } from "../db/status-sql";
import { resolveCardExecutor } from "../notices/card-executor";
import { managerOf } from "../queue/store";
import { errorMessage } from "../shared/errors";
import type { TaskActivity, TaskActivitySession } from "../shared/task-activity";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Who works on a card that has not started, from stored facts only: the attachment (its origin and preset), the parent/child thread
 * link, the executor assignment (queue head, recorded launch) and the structured first work brief. A session title never decides anything here.
 */
export interface Candidate { id: string; projectId: string; key: string; status: string }
/** Only a verified executor contributes new observations. Inherited links remain references. */
export type Seen =
  | { kind: "executor"; threadId: string; linkId: string; turnKey: string }
  | { kind: "none" }
  | { kind: "unknown"; reason: string };

const NONE: Seen = { kind: "none" };
const unknown = (reason: string): Seen => ({ kind: "unknown", reason });
const PARALLEL = 4;
const PROVENANCE_ORIGINS = ["delegate_spawn", "delegate_existing", "scheduled_spawn", "scheduled_existing", "manual"];

interface LinkRow { id: string; thread_id: string; preset_name: string; link_origin: string | null; created_for_task: number }
/** A Parent thread link is the accountability fallback, never a recorded assignment: recognized by its stored origin or its legacy preset name. */
const isParentLink = (link: Pick<LinkRow, "preset_name" | "link_origin">) => link.link_origin === "parent" || link.preset_name === "Parent thread";

/** The unarchived, non-epic cards of the project in a not-started status that have a session attached. */
export function candidatesOf(db: Database, projectId: string, taskId?: string): Candidate[] {
  return db.prepare<(string | null)[], { id: string; project_id: string; key: string; status: string }>(
    `SELECT t.id, t.project_id, p.prefix || '-' || t.number AS key, t.status FROM tasks t JOIN projects p ON p.id=t.project_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND ${notStartedSql("t", "p")}
       AND EXISTS (SELECT 1 FROM task_threads l WHERE l.task_id=t.id) AND (? IS NULL OR t.id=?) ORDER BY t.id`)
    .all(projectId, taskId ?? null, taskId ?? null).map((row) => ({ id: row.id, projectId: row.project_id, key: row.key, status: row.status }));
}

/** Whether the card was explicitly given to the thread: its queue head, or the session a recorded start launched. */
const assignedTo = (db: Database, taskId: string, threadId: string) => Boolean(db.prepare<[string, string, string, string], { found: number }>(
  `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM task_queue q WHERE q.task_id=? AND q.thread_id=? AND NOT EXISTS (SELECT 1 FROM task_queue e WHERE e.project_id=q.project_id AND e.thread_id=q.thread_id AND e.position<q.position))
     OR EXISTS (SELECT 1 FROM scheduled_starts s WHERE s.task_id=? AND s.thread_id=? AND s.state='launched')`).get(taskId, threadId, taskId, threadId));

const hasProvenance = (db: Database, taskId: string, link: LinkRow) =>
  !isParentLink(link) && (link.created_for_task === 1 || (link.link_origin !== null && PROVENANCE_ORIGINS.includes(link.link_origin)) || assignedTo(db, taskId, link.thread_id));

/** Other unfinished cards this thread is assigned to, with a recorded provenance: more than the one card makes an unfocused turn ambiguous. */
function otherAssignedCards(db: Database, taskId: string, threadId: string): number {
  return db.prepare<[string, string], LinkRow & { task_id: string }>(
    `SELECT l.id, l.thread_id, l.preset_name, l.link_origin, l.created_for_task, l.task_id FROM task_threads l JOIN tasks t ON t.id=l.task_id
     WHERE l.thread_id=? AND l.task_id<>? AND t.archived_at IS NULL AND NOT ${isClosedIn("t")}`)
    .all(threadId, taskId).filter((row) => hasProvenance(db, row.task_id, row)).length;
}

async function observeOne(bb: BbPluginApi, candidate: Candidate, activity: TaskActivity | undefined): Promise<Seen> {
  const db = bb.storage.database();
  if (!activity?.diagnostics?.complete) return unknown("session activity could not be read completely");
  const working = activity.sessions.filter((session) => session.state === "working");
  if (!working.length) return NONE;
  const links = db.prepare<[string], LinkRow>("SELECT id, thread_id, preset_name, link_origin, created_for_task FROM task_threads WHERE task_id=? ORDER BY thread_id").all(candidate.id);
  const linkOf = (threadId: string) => links.find((link) => link.thread_id === threadId);
  const manager = managerOf(db, candidate.projectId);
  const resolved = await resolveCardExecutor(bb, candidate.id, { liveOnly: true });
  if (resolved.kind === "unknown") return unknown("the card's executor could not be resolved");
  const result = (session: TaskActivitySession, link: LinkRow): Seen => {
    // The same card, thread and attachment must still hold after every read above.
    if (!resolved.current()) return unknown("the card's assignment changed while it was read");
    return session.diagnostics?.turnId ? { kind: "executor", threadId: session.threadId, linkId: link.id, turnKey: session.diagnostics.turnId } : unknown("the current turn could not be identified");
  };

  // An ordinary executor: the one live executor the card's assignment names, executing now, whose turn is aimed at this card.
  if (resolved.kind === "executor" && resolved.canRemind) {
    const link = linkOf(resolved.thread.id);
    const session = working.find((item) => item.threadId === resolved.thread.id);
    if (link && session && !isParentLink(link)) {
      if (resolved.thread.id === manager) return NONE;
      const focus = session.diagnostics?.focusedTaskId ?? null;
      if (focus !== null && focus !== candidate.id) return NONE;
      if (focus === null && (!hasProvenance(db, candidate.id, link) || otherAssignedCards(db, candidate.id, link.thread_id) > 0)) return NONE;
      return result(session, link);
    }
  }

  return NONE;
}

/**
 * What each candidate's work is right now. A read that fails or cannot be completed is `unknown`, never a verdict: it neither starts nor
 * ends a stay by itself, the caller breaks the run.
 */
export async function observeCandidates(bb: BbPluginApi, store: TasksApiStore, candidates: readonly Candidate[]): Promise<Map<string, Seen>> {
  const seen = new Map<string, Seen>();
  if (!candidates.length) return seen;
  let activity: Map<string, TaskActivity>;
  try { activity = await activityService(bb, store).metadata(candidates.map((candidate) => candidate.id)); } catch (error) {
    for (const candidate of candidates) seen.set(candidate.id, unknown(errorMessage(error)));
    return seen;
  }
  const work = [...candidates];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, work.length) }, async () => {
    for (let candidate = work.shift(); candidate; candidate = work.shift()) {
      try { seen.set(candidate.id, await observeOne(bb, candidate, activity.get(candidate.id))); } catch (error) { seen.set(candidate.id, unknown(errorMessage(error))); }
    }
  }));
  return seen;
}
