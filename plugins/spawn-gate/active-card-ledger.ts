import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { StartRefusal } from "./refusal";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// Bindings are snapshots: they must survive a card being moved or deleted.
export interface ActiveCardBinding {
  localId: string;
  attemptId: string;
  taskId: string;
  bbProjectId: string;
  parentThreadId: string;
  role: string;
  workBoardLaunchId?: string;
  requestDigest: string;
  cardKey: string;
  sourceBranch: string;
  sourceCommit: string;
}

export type ActiveCardPhase = "reserve_pending" | "off" | "reserved" | "dispatching" | "unknown" | "child_confirmed" | "attached" | "released" | "no_start";

export interface ActiveCardRecord {
  localId: string;
  attemptId: string;
  taskId: string;
  bbProjectId: string;
  parentThreadId: string;
  role: string;
  workBoardLaunchId: string | null;
  requestDigest: string;
  cardKey: string;
  sourceBranch: string;
  sourceCommit: string;
  phase: ActiveCardPhase;
  reservationId: string | null;
  tokenDigest: string | null;
  childId: string | null;
  dispatchAt: string | null;
  marker: string | null;
  /** When this process first recorded the child; null for rows written before the column existed. */
  childAt: string | null;
}

/**
 * `onChild` runs in the same transaction as the child binding, with the time the ledger first saw the child.
 * It must be idempotent and never block the ledger: a failure leaves the child bound, and the caller's
 * recovery pass over `childEvidence` writes whatever the callback missed.
 */
export function createActiveCardLedger(db: Database, onChild: (localId: string, childId: string, at: string | null) => void = () => {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS active_card_launches_v1 (
    local_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, task_id TEXT NOT NULL, bb_project_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL, role TEXT NOT NULL, work_board_launch_id TEXT UNIQUE,
    request_digest TEXT NOT NULL, card_key TEXT NOT NULL, source_branch TEXT NOT NULL, source_commit TEXT NOT NULL, phase TEXT NOT NULL, reservation_id TEXT UNIQUE, token_digest TEXT UNIQUE,
    child_id TEXT, dispatch_at TEXT, marker TEXT
  );`);
  if (!db.prepare<[], { name: string }>("PRAGMA table_info(active_card_launches_v1)").all().some(column => column.name === "child_at")) {
    db.exec("ALTER TABLE active_card_launches_v1 ADD COLUMN child_at TEXT");
  }
  const select = `SELECT local_id AS localId, attempt_id AS attemptId, task_id AS taskId,
    bb_project_id AS bbProjectId, parent_thread_id AS parentThreadId, role,
    work_board_launch_id AS workBoardLaunchId, request_digest AS requestDigest, card_key AS cardKey, source_branch AS sourceBranch, source_commit AS sourceCommit,
    phase, reservation_id AS reservationId,
    token_digest AS tokenDigest, child_id AS childId, dispatch_at AS dispatchAt, marker, child_at AS childAt FROM active_card_launches_v1`;
  const get = db.prepare<[string], ActiveCardRecord>(`${select} WHERE local_id = ?`);
  const insert = db.prepare(`INSERT OR IGNORE INTO active_card_launches_v1
    (local_id, attempt_id, task_id, bb_project_id, parent_thread_id, role, work_board_launch_id,
      request_digest, card_key, source_branch, source_commit, phase)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserve_pending')`);
  const bind = db.transaction((binding: ActiveCardBinding) => {
    insert.run(binding.localId, binding.attemptId, binding.taskId, binding.bbProjectId, binding.parentThreadId,
      binding.role, binding.workBoardLaunchId ?? null, binding.requestDigest, binding.cardKey, binding.sourceBranch, binding.sourceCommit);
    const row = get.get(binding.localId);
    if (!row || row.attemptId !== binding.attemptId || row.taskId !== binding.taskId || row.bbProjectId !== binding.bbProjectId ||
        row.parentThreadId !== binding.parentThreadId || row.role !== binding.role ||
        row.workBoardLaunchId !== (binding.workBoardLaunchId ?? null) || row.requestDigest !== binding.requestDigest ||
        (row.phase !== "reserve_pending" && (row.sourceBranch !== binding.sourceBranch || row.sourceCommit !== binding.sourceCommit))) {
      throw new StartRefusal("attempt_conflict", "This active-card attempt has a different launch binding.");
    }
    return row;
  });
  const recordAdmission = db.prepare<[ActiveCardPhase, string | null, string, string, string]>(`UPDATE active_card_launches_v1
    SET phase = ?, reservation_id = ?, source_branch = ?, source_commit = ?
    WHERE local_id = ? AND phase = 'reserve_pending'`);
  const claim = db.prepare(`UPDATE active_card_launches_v1 SET phase = 'dispatching', dispatch_at = ?, marker = ?
    WHERE local_id = ? AND phase IN ('off', 'reserved')`);
  const token = db.prepare(`UPDATE active_card_launches_v1 SET token_digest = ?
    WHERE local_id = ? AND phase = 'dispatching' AND token_digest IS NULL`);
  const child = db.prepare(`UPDATE active_card_launches_v1 SET phase = 'child_confirmed', child_id = ?,
      child_at = COALESCE(child_at, ?)
    WHERE local_id = ? AND phase IN ('dispatching', 'unknown', 'child_confirmed')
      AND (child_id IS NULL OR child_id = ?)`);
  const notify = (localId: string, childId: string) => {
    try { onChild(localId, childId, get.get(localId)?.childAt ?? null); } catch { /* Telemetry never blocks a launch. */ }
  };
  const bindChild = db.transaction((localId: string, childId: string) => {
    const changed = child.run(childId, new Date().toISOString(), localId, childId).changes === 1;
    if (changed) notify(localId, childId);
    return changed;
  });
  const unknown = db.prepare(`UPDATE active_card_launches_v1 SET phase = 'unknown'
    WHERE local_id = ? AND phase = 'dispatching'`);
  const byToken = db.prepare<[string], ActiveCardRecord>(`${select} WHERE token_digest = ?`);
  const transition = db.prepare<[ActiveCardPhase, string, ActiveCardPhase]>(`UPDATE active_card_launches_v1
    SET phase = ? WHERE local_id = ? AND phase = ?`);
  const pending = db.prepare<[], ActiveCardRecord>(`${select}
    WHERE phase IN ('no_start','dispatching','unknown','child_confirmed') ORDER BY rowid`);
  const unresolved = db.prepare<[string, string], ActiveCardRecord>(`${select} WHERE task_id = ? AND local_id <> ?
    AND phase IN ('reserved','off','dispatching','unknown','child_confirmed') LIMIT 1`);
  const byReservation = db.prepare<[string, string], ActiveCardRecord>(
    `${select} WHERE attempt_id = ? AND reservation_id = ?`);
  const preDispatch = db.prepare<[], ActiveCardRecord>(`${select} WHERE phase IN ('reserved','off')`);
  return {
    bind,
    byReservation: (attemptId: string, reservationId: string) => byReservation.get(attemptId, reservationId),
    preDispatch: () => preDispatch.all(),
    findPending: (taskId: string, digest: string) => db.prepare<[string, string], ActiveCardRecord>(
      `${select} WHERE task_id = ? AND request_digest = ? AND phase = 'reserve_pending' ORDER BY rowid DESC LIMIT 1`,
    ).get(taskId, digest),
    pending: () => pending.all(),
    unresolved: (taskId: string, attemptId: string) => unresolved.get(taskId, attemptId),
    transition: (attemptId: string, from: ActiveCardPhase, to: ActiveCardPhase) =>
      transition.run(to, attemptId, from).changes === 1,
    linkToken: (attemptId: string, digest: string) => {
      if (!token.run(digest, attemptId).changes) throw new Error("No active card dispatch owns this token");
    },
    consume: (digest: string, threadId: string) => {
      const row = byToken.get(digest);
      if (!row) return;
      if (!bindChild(row.localId, threadId) && row.childId !== threadId) {
        throw new Error("Active card dispatch is bound to another child or already released");
      }
    },
    get: (attemptId: string) => get.get(attemptId) as ActiveCardRecord | undefined,
    recordAdmission: (localId: string, reservationId: string | null, source: { sourceBranch: string; sourceCommit: string }) =>
      recordAdmission.run(reservationId === null ? "off" : "reserved", reservationId,
        source.sourceBranch, source.sourceCommit, localId).changes === 1,
    claimDispatch: (attemptId: string, dispatchAt: string, marker: string) => claim.run(dispatchAt, marker, attemptId).changes === 1,
    recordToken: (attemptId: string, digest: string) => token.run(digest, attemptId).changes === 1,
    recordChild: (attemptId: string, childId: string) => bindChild(attemptId, childId),
    markUnknown: (attemptId: string) => unknown.run(attemptId).changes === 1,
  };
}
