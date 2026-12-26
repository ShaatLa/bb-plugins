import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isLiveExecutorThread, resolveCardExecutor } from "../notices/card-executor";
import { isClosedStatus } from "../shared/workflow-policy";
import { parkedLead } from "./parked-lead";
import { currentStay, leaveQueue, rowOf, START_QUEUE, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type StartEligibility =
  | { kind: "waiting"; current: () => boolean }
  | { kind: "started"; cause: "started" | "closed" | "archived"; current: () => boolean }
  | { kind: "unknown" };

export async function inspectStartEligibility(bb: BbPluginApi, taskId: string): Promise<StartEligibility> {
  const db = bb.storage.database();
  const task = db.prepare<[string], { project_id: string; status: string; archived_at: string | null; has_links: number }>(
    "SELECT project_id,status,archived_at,EXISTS(SELECT 1 FROM task_threads WHERE task_id=tasks.id) AS has_links FROM tasks WHERE id=?",
  );
  const departure = (row: ReturnType<typeof task.get>) => {
    if (!row) return "closed";
    if (row.archived_at) return "archived";
    return isClosedStatus(zoneOf(db, row.project_id), row.status) ? "closed" : null;
  };
  const initial = task.get(taskId);
  const cause = departure(initial);
  if (cause) return { kind: "started", cause, current: () => departure(task.get(taskId)) === cause };
  const executor = initial?.has_links ? await resolveCardExecutor(bb, taskId, { liveOnly: true }) : undefined;
  // The lead a parked card is queued for sits attached to it: that alone does not start it.
  const lead = executor?.kind === "executor" && parkedLead(db, taskId) === executor.thread.id ? executor.thread.id : null;
  const current = () => {
    const row = task.get(taskId);
    return departure(row) === null && (executor ? executor.kind !== "unknown" && executor.current() : !row?.has_links) && (!lead || parkedLead(db, taskId) === lead);
  };
  if (!current()) return { kind: "unknown" };
  if (executor?.kind === "executor" && !lead) return { kind: "started", cause: "started", current };

  // Spawn Gate or core can return a thread id before Work Board finishes attaching it.
  // A live launch awaiting attachment suppresses another ready/start verdict, without ending this stay.
  const unattached = db.prepare<[string], { thread_id: string }>(
    `SELECT DISTINCT s.thread_id FROM scheduled_starts s WHERE s.task_id=? AND s.state='launched'
       AND s.attached=0 AND s.thread_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM task_threads t WHERE t.task_id=s.task_id AND t.thread_id=s.thread_id
       ) ORDER BY s.thread_id`,
  );
  const pending = unattached.all(taskId);
  if (pending.length) {
    try {
      const signal = AbortSignal.timeout(750);
      const threads = await Promise.all(pending.map(({ thread_id: threadId }) =>
        bb.sdk.threads.get({ threadId, signal }).catch((error: unknown) => {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return null;
          throw error;
        })));
      if (threads.some(thread => thread && isLiveExecutorThread(thread))) return { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  }
  const stillWaiting = () => current() && JSON.stringify(unattached.all(taskId)) === JSON.stringify(pending);
  return stillWaiting() ? { kind: "waiting", current: stillWaiting } : { kind: "unknown" };
}

export function removeStartedStartQueueCard(db: Database, taskId: string, stay: string | null, proof: StartEligibility): boolean {
  if (proof.kind !== "started") return false;
  return db.transaction(() => {
    const position = rowOf(db, taskId);
    if (position?.thread_id !== START_QUEUE || (currentStay(db, taskId)?.stay ?? null) !== stay || !proof.current()) return false;
    // Never remove an in-flight or held automatic unassigned stay based on discovered names, roleless links or inferred workers: only gate-confirmed lead settlement removes it.
    const autoHeld = db.prepare<[string, string, string], { one: number }>(
      `SELECT 1 AS one FROM scheduled_starts WHERE task_id=? AND origin='auto_unassigned' AND state IN ('launching','unknown')
       UNION ALL SELECT 1 FROM active_card_gate_attempts WHERE task_id=? AND state IN ('reserved','unknown','attachment_pending') AND launch_id IN (SELECT launch_id FROM scheduled_starts WHERE task_id=? AND origin='auto_unassigned') LIMIT 1`,
    ).get(taskId, taskId, taskId);
    if (autoHeld) return false;
    leaveQueue(db, taskId, { actor: "Work Board", cause: proof.cause });
    return true;
  })();
}

export async function requireWaitingForStart(bb: BbPluginApi, taskId: string): Promise<() => boolean> {
  const proof = await inspectStartEligibility(bb, taskId);
  if (proof.kind === "started") throw new Error("This card has already started");
  if (proof.kind === "unknown") throw new Error("Could not verify whether this card has already started; try again");
  return proof.current;
}
