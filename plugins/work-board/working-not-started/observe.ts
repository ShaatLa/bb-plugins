import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activityService } from "../activity";
import type { TasksApiStore } from "../api";
import { executorHolderRoles } from "../config/executor-holder-roles";
import { isClosedIn, notStartedSql } from "../db/status-sql";
import { initialBriefRole, resolveCardExecutor, reviewLabels } from "../notices/card-executor";
import { managerOf } from "../queue/store";
import { errorMessage } from "../shared/errors";
import type { TaskActivity, TaskActivitySession } from "../shared/task-activity";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Who works on a card that has not started, from stored facts only: the attachment (its origin and preset), the parent/child thread
 * link, the executor assignment (queue head, recorded launch) and the structured first work brief. A session title never decides anything here.
 */
export interface Candidate { id: string; projectId: string; key: string; status: string }
/** `executor`: a session verified as executing this very card. `parent`: an inherited Parent thread link that makes the card show Working; whether it works on the card is not known. */
export type Seen =
  | { kind: "executor" | "parent"; threadId: string; linkId: string; turnKey: string }
  | { kind: "none" }
  | { kind: "unknown"; reason: string };

const NONE: Seen = { kind: "none" };
const unknown = (reason: string): Seen => ({ kind: "unknown", reason });
const BRIEF_MS = 750;
const PARALLEL = 4;
const PROVENANCE_ORIGINS = ["delegate_spawn", "delegate_existing", "scheduled_spawn", "scheduled_existing", "manual"];

interface LinkRow { id: string; thread_id: string; preset_name: string; link_origin: string | null; created_for_task: number }
/** A Parent thread link is the accountability fallback, never a recorded assignment: recognized by its stored origin or its legacy preset name. */
export const isParentLink = (link: Pick<LinkRow, "preset_name" | "link_origin">) => link.link_origin === "parent" || link.preset_name === "Parent thread";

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
  `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM task_queue q WHERE q.task_id=? AND q.thread_id=? AND q.position=1)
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

const isPlanReviewer = (db: Database, taskId: string, threadId: string) => Boolean(db.prepare<[string, string], { found: number }>(
  "SELECT 1 AS found FROM task_plan_reviews WHERE task_id=? AND reviewer_thread=?").get(taskId, threadId));

/** A reader, reviewer or check session by its recorded plan review or its structured first brief; `undefined` when the brief could not be read. */
async function reviewerOnly(bb: BbPluginApi, db: Database, candidate: Candidate, threadId: string): Promise<boolean | undefined> {
  if (isPlanReviewer(db, candidate.id, threadId)) return true;
  try {
    const role = await initialBriefRole(bb, threadId, candidate.key, AbortSignal.timeout(BRIEF_MS));
    return role !== null && reviewLabels.has(role);
  } catch { return undefined; }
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
  const result = (kind: "executor" | "parent", session: TaskActivitySession, link: LinkRow): Seen => {
    // The same card, thread and attachment must still hold after every read above.
    if (!resolved.current()) return unknown("the card's assignment changed while it was read");
    return session.diagnostics?.turnId ? { kind, threadId: session.threadId, linkId: link.id, turnKey: session.diagnostics.turnId } : unknown("the current turn could not be identified");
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
      return result("executor", session, link);
    }
  }

  // An inherited Parent thread link that makes the card show Working.
  const parents = links.filter((link) => isParentLink(link) && working.some((session) => session.threadId === link.thread_id));
  if (parents.length !== 1) return NONE;
  const link = parents[0]!, session = working.find((item) => item.threadId === link.thread_id)!;
  const others = working.filter((item) => item.threadId !== link.thread_id);
  // The linked session must not be a reviewer, and any other working session is a competing worker unless it is one.
  const own = await reviewerOnly(bb, db, candidate, link.thread_id);
  if (own === undefined) return unknown("the linked session's role could not be read");
  if (own) return NONE;
  for (const other of others) {
    const role = await reviewerOnly(bb, db, candidate, other.threadId);
    if (role === undefined) return unknown("a competing session's role could not be read");
    if (!role) return NONE;
  }
  // A different live executor the card's assignment resolves to (even an idle one) is the executor: the parent only keeps the link reminder.
  const otherExecutor = resolved.kind === "executor" && resolved.thread.id !== link.thread_id;
  if (!otherExecutor && link.thread_id !== manager && (session.diagnostics?.focusedTaskId ?? null) === candidate.id) {
    // Positive evidence for this very card: an explicit assignment, or a structured first brief naming the card with a configured holder role.
    let evidence = assignedTo(db, candidate.id, link.thread_id);
    if (!evidence) {
      const holders = executorHolderRoles(db, candidate.projectId);
      const role = holders.length ? await initialBriefRole(bb, link.thread_id, candidate.key, AbortSignal.timeout(BRIEF_MS)).catch(() => undefined) : null;
      if (role === undefined) return unknown("the linked session's brief could not be read");
      evidence = role !== null && holders.includes(role);
    }
    if (evidence) return result("executor", session, link);
  }
  return result("parent", session, link);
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
