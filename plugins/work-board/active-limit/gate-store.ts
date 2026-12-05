import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { GATE_UNRESOLVED, type GateStateUnresolved } from "../shared/active-gate";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// Spawn Gate's attempts, one compact row each. A separate table from the local reservations on purpose: the sweep, the marker recovery and the owner's release of a
// local launch never see these rows. Card, tracker and project ids are snapshots (no foreign keys); no row is ever deleted.

export type GateState = "reserved" | "unknown" | "attachment_pending" | "attached" | "released";
export type GateSlot = "new" | "existing" | "exempt";
export interface GateAttempt {
  attemptId: string; reservationId: string; taskId: string; taskKey: string; projectId: string; bbProjectId: string; parentThreadId: string; role: string;
  launchId: string | null; slot: GateSlot; state: GateState; threadId: string | null; pendingReason: string | null; outcomeCause: string | null; createdAt: string; updatedAt: string;
}
interface Row {
  attempt_id: string; reservation_id: string; task_id: string; task_key: string; project_id: string; bb_project_id: string; parent_thread_id: string; role: string;
  launch_id: string | null; slot: GateSlot; state: GateState; thread_id: string | null; pending_reason: string | null; outcome_cause: string | null; created_at: string; updated_at: string;
}
const toAttempt = (row: Row): GateAttempt => ({
  attemptId: row.attempt_id, reservationId: row.reservation_id, taskId: row.task_id, taskKey: row.task_key, projectId: row.project_id, bbProjectId: row.bb_project_id,
  parentThreadId: row.parent_thread_id, role: row.role, launchId: row.launch_id, slot: row.slot, state: row.state, threadId: row.thread_id,
  pendingReason: row.pending_reason, outcomeCause: row.outcome_cause, createdAt: row.created_at, updatedAt: row.updated_at,
});

export const isUnresolved = (state: GateState): state is GateStateUnresolved => (GATE_UNRESOLVED as readonly string[]).includes(state);
const OPEN = "state IN ('reserved','unknown','attachment_pending')";

export const getAttempt = (db: Database, attemptId: string): GateAttempt | undefined => {
  const row = db.prepare<[string], Row>("SELECT * FROM active_card_gate_attempts WHERE attempt_id=?").get(attemptId);
  return row && toAttempt(row);
};
export const getAttemptByLaunch = (db: Database, launchId: string): GateAttempt | undefined => {
  const row = db.prepare<[string], Row>("SELECT * FROM active_card_gate_attempts WHERE launch_id=?").get(launchId);
  return row && toAttempt(row);
};
/** The card's one unresolved gate attempt: a different launch never starts beside it. */
export const openGateAttemptOf = (db: Database, taskId: string): GateAttempt | undefined => {
  const row = db.prepare<[string], Row>(`SELECT * FROM active_card_gate_attempts WHERE task_id=? AND ${OPEN} LIMIT 1`).get(taskId);
  return row && toAttempt(row);
};
export const listUnresolvedGateAttempts = (db: Database, projectId: string): GateAttempt[] =>
  db.prepare<[string], Row>(`SELECT * FROM active_card_gate_attempts WHERE project_id=? AND ${OPEN} ORDER BY created_at`).all(projectId).map(toAttempt);

/** Whether a replay carries exactly the binding the attempt was admitted under. The binding never changes. */
export const sameBinding = (attempt: GateAttempt, input: { taskId: string; bbProjectId: string; parentThreadId: string; role: string; workBoardLaunchId?: string | undefined }) =>
  attempt.taskId === input.taskId && attempt.bbProjectId === input.bbProjectId && attempt.parentThreadId === input.parentThreadId && attempt.role === input.role
  && attempt.launchId === (input.workBoardLaunchId ?? null);

export function insertAttempt(db: Database, input: Omit<GateAttempt, "reservationId" | "state" | "threadId" | "pendingReason" | "outcomeCause" | "createdAt" | "updatedAt">): GateAttempt {
  const at = new Date().toISOString();
  db.prepare<(string | null)[]>(
    "INSERT INTO active_card_gate_attempts(attempt_id, reservation_id, task_id, task_key, project_id, bb_project_id, parent_thread_id, role, launch_id, slot, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'reserved',?,?)",
  ).run(input.attemptId, randomUUID(), input.taskId, input.taskKey, input.projectId, input.bbProjectId, input.parentThreadId, input.role, input.launchId, input.slot, at, at);
  return getAttempt(db, input.attemptId)!;
}

/**
 * Moves an attempt to a state, only from the states given and only while the bound child is still the one the caller verified (`threadId`: the child the transition rests
 * on, null when none is bound yet). False when the row is no longer in that position, which the caller reads as "someone else settled it".
 */
export function transition(db: Database, attemptId: string, from: readonly GateState[], to: GateState, patch: { threadId?: string | null; pendingReason?: string | null; outcomeCause?: string | null; expectThread?: string | null } = {}): boolean {
  const marks = from.map(() => "?").join(",");
  const expected = patch.expectThread;
  const result = db.prepare<(string | null)[]>(
    `UPDATE active_card_gate_attempts SET state=?, thread_id=COALESCE(?, thread_id), pending_reason=?, outcome_cause=COALESCE(?, outcome_cause), updated_at=?
     WHERE attempt_id=? AND state IN (${marks}) ${expected === undefined ? "" : "AND thread_id IS ?"}`,
  ).run(to, patch.threadId ?? null, patch.pendingReason ?? null, patch.outcomeCause ?? null, new Date().toISOString(), attemptId, ...from, ...(expected === undefined ? [] : [expected]));
  return result.changes > 0;
}
