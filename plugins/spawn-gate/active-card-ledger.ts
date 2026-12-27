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

export interface OperatorCloseRecord {
  attemptId: string; reservationId: string; localId: string; state: "authorized" | "refused" | "closed";
  decisionId: string; decisionRevision: number; optionId: string; operator: string; taskId: string; cardKey: string;
  workBoardProjectId: string; bbProjectId: string; parentThreadId: string; role: string; childId: string; facts: string; observed: string; staffing: string | null; authorizedAt: string; closedAt: string | null; resumed: string; dispatchAt: string; settleSent: number; history: string; evidenceSeq: number; refusedAt: string | null;
}

/** The one local approval of the operator close: written once, never replaced, edited or listed. */
export interface OperatorGrantPair {
  attemptId: string; reservationId: string; childId: string; taskKey: string; taskId: string; workBoardProjectId: string;
  bbProjectId: string; parentThreadId: string; role: string; localId: string; requestDigest: string; staffing: boolean;
}
export interface OperatorGrant {
  decisionId: string; decisionRevision: number; optionId: string; installedBy: string; installedAt: string; pairs: OperatorGrantPair[];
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

export function createActiveCardLedger(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS active_card_launches_v1 (
    local_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, task_id TEXT NOT NULL, bb_project_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL, role TEXT NOT NULL, work_board_launch_id TEXT UNIQUE,
    request_digest TEXT NOT NULL, card_key TEXT NOT NULL, source_branch TEXT NOT NULL, source_commit TEXT NOT NULL, phase TEXT NOT NULL, reservation_id TEXT UNIQUE, token_digest TEXT UNIQUE,
    child_id TEXT, dispatch_at TEXT, marker TEXT
  );`);
  if (!db.prepare<[], { name: string }>("PRAGMA table_info(active_card_launches_v1)").all().some(column => column.name === "child_at")) {
    db.exec("ALTER TABLE active_card_launches_v1 ADD COLUMN child_at TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS active_card_launches_child ON active_card_launches_v1(bb_project_id, child_id)");
  // Only unfinished rows are indexed, so the lookups below do not grow with the history of attached and released launches.
  // SQLite uses a partial index only for a query that repeats its condition.
  const unfinished = "phase <> 'attached' AND phase <> 'released'";
  db.exec(`CREATE INDEX IF NOT EXISTS active_card_launches_unfinished ON active_card_launches_v1(phase, task_id) WHERE ${unfinished}`);
  // One audit record per pair: the grant of the operator close is spent by inserting it.
  db.exec(`CREATE TABLE IF NOT EXISTS active_card_operator_close_v1 (
    attempt_id TEXT NOT NULL, reservation_id TEXT NOT NULL, local_id TEXT NOT NULL, state TEXT NOT NULL,
    decision_id TEXT NOT NULL, decision_revision INTEGER NOT NULL, option_id TEXT NOT NULL, operator TEXT NOT NULL,
    task_id TEXT NOT NULL, card_key TEXT NOT NULL, work_board_project_id TEXT NOT NULL, bb_project_id TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL, role TEXT NOT NULL, child_id TEXT NOT NULL, facts TEXT NOT NULL, observed TEXT NOT NULL,
    staffing TEXT, authorized_at TEXT NOT NULL, closed_at TEXT, resumed TEXT NOT NULL DEFAULT '[]', dispatch_at TEXT NOT NULL DEFAULT '', settle_sent INTEGER NOT NULL DEFAULT 0, history TEXT NOT NULL DEFAULT '[]', evidence_seq INTEGER NOT NULL DEFAULT 1, refused_at TEXT, PRIMARY KEY (attempt_id, reservation_id)
  );`);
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
      AND (child_id IS NULL OR child_id = ?)
      AND NOT EXISTS (SELECT 1 FROM active_card_operator_close_v1 c WHERE c.local_id = active_card_launches_v1.local_id AND c.state = 'authorized')`);
  const bindChild = (localId: string, childId: string) => child.run(childId, new Date().toISOString(), localId, childId).changes === 1;
  const unknown = db.prepare(`UPDATE active_card_launches_v1 SET phase = 'unknown'
    WHERE local_id = ? AND phase = 'dispatching'`);
  const byToken = db.prepare<[string], ActiveCardRecord>(`${select} WHERE token_digest = ?`);
  const transition = db.prepare<[ActiveCardPhase, string, ActiveCardPhase]>(`UPDATE active_card_launches_v1
    SET phase = ? WHERE local_id = ? AND phase = ?`);
  const pending = db.prepare<[], ActiveCardRecord>(`${select}
    WHERE phase IN ('no_start','dispatching','unknown','child_confirmed') AND ${unfinished} ORDER BY rowid`);
  // An attempt the unresolved gate refused before any reserve call was submitted. Any later submission passes the gate first and
  // clears this, so a row with the mark is definitely not awaiting a reserve call.
  db.exec("CREATE TABLE IF NOT EXISTS active_card_reserve_refused_v1 (local_id TEXT PRIMARY KEY)");
  const markRefused = db.prepare("INSERT OR IGNORE INTO active_card_reserve_refused_v1 VALUES (?)");
  // Attempts that passed the gate in this activation and so may have submitted a reserve call: never marked refused later.
  const passedGate = new Set<string>();
  const clearRefused = db.prepare("DELETE FROM active_card_reserve_refused_v1 WHERE local_id = ?");
  const refusedMark = db.prepare<[string], { one: number }>("SELECT 1 AS one FROM active_card_reserve_refused_v1 WHERE local_id = ?");
  const closingScope = db.prepare<[string, string, string, string], ActiveCardRecord>(`${select}
    WHERE local_id IN (SELECT local_id FROM active_card_operator_close_v1
      WHERE state = 'authorized' AND bb_project_id = ? AND (card_key = ? OR task_id = ?)) AND local_id <> ? LIMIT 1`);
  const unresolved = db.prepare<[string, string], ActiveCardRecord>(`${select} WHERE task_id = ? AND local_id <> ?
    AND phase IN ('reserved','off','dispatching','unknown','child_confirmed') AND ${unfinished} ORDER BY rowid LIMIT 1`);
  const byReservation = db.prepare<[string, string], ActiveCardRecord>(
    `${select} WHERE attempt_id = ? AND reservation_id = ?`);
  const operatorClose = db.prepare<[string, string], OperatorCloseRecord>(`SELECT attempt_id AS attemptId, reservation_id AS reservationId,
    local_id AS localId, state, decision_id AS decisionId, decision_revision AS decisionRevision, option_id AS optionId, operator,
    task_id AS taskId, card_key AS cardKey, work_board_project_id AS workBoardProjectId, bb_project_id AS bbProjectId,
    parent_thread_id AS parentThreadId, role, child_id AS childId, facts, observed, staffing, authorized_at AS authorizedAt,
    closed_at AS closedAt, resumed, dispatch_at AS dispatchAt, settle_sent AS settleSent, history, evidence_seq AS evidenceSeq, refused_at AS refusedAt FROM active_card_operator_close_v1 WHERE attempt_id = ? AND reservation_id = ?`);
  const noteResumed = db.prepare("UPDATE active_card_operator_close_v1 SET resumed = ? WHERE attempt_id = ? AND reservation_id = ? AND state <> 'closed'");
  const authorize = db.prepare(`INSERT INTO active_card_operator_close_v1
    (attempt_id, reservation_id, local_id, state, decision_id, decision_revision, option_id, operator, task_id, card_key,
      work_board_project_id, bb_project_id, parent_thread_id, role, child_id, facts, observed, staffing, authorized_at, dispatch_at)
    VALUES (?, ?, ?, 'authorized', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Counts the settle calls ever sent for this approval. An explicit refusal lifts the guard only for the very first send (nothing
  // else can still be pending in Work Board); the count restarts at zero then, since no call is outstanding.
  const sendClose = db.prepare(`UPDATE active_card_operator_close_v1 SET settle_sent = settle_sent + 1
    WHERE attempt_id = ? AND reservation_id = ? AND state = 'authorized'`);
  // The refusal time is the time Work Board's refusal was observed, stored in the same write as the state change.
  const refuseClose = db.prepare(`UPDATE active_card_operator_close_v1 SET state = 'refused', settle_sent = 0, refused_at = ?
    WHERE attempt_id = ? AND reservation_id = ? AND state = 'authorized' AND settle_sent = ?`);
  // A new send after an explicit refusal keeps the claim and moves the refused send's evidence into history; the evidence of the new
  // send replaces it as the current snapshot, numbered by `evidence_seq`, which the terminal record then references.
  const resumeClose = db.prepare(`UPDATE active_card_operator_close_v1 SET state = 'authorized', observed = ?, facts = ?, staffing = ?,
      history = ?, evidence_seq = evidence_seq + 1, refused_at = NULL
    WHERE attempt_id = ? AND reservation_id = ? AND state = 'refused'`);
  const finishClose = db.prepare(`UPDATE active_card_operator_close_v1 SET state = 'closed', closed_at = ?
    WHERE attempt_id = ? AND reservation_id = ? AND state = 'authorized'`);
  // The child id is only ever set, never cleared; a row with a child is never touched. `child_at` stays exactly as stored, null
  // included: the close never invents a sighting time, it only records its own time as `closed_at`. No telemetry callback runs.
  const releaseClosed = db.prepare(`UPDATE active_card_launches_v1 SET phase = 'released', child_id = ?
    WHERE local_id = ? AND attempt_id = ? AND reservation_id = ? AND phase = 'unknown' AND child_id IS NULL`);
  db.exec(`CREATE TABLE IF NOT EXISTS active_card_operator_grant_v1 (
    one INTEGER PRIMARY KEY CHECK (one = 1), decision_id TEXT NOT NULL, decision_revision INTEGER NOT NULL, option_id TEXT NOT NULL,
    installed_by TEXT NOT NULL, installed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS active_card_operator_grant_pair_v1 (
    attempt_id TEXT NOT NULL, reservation_id TEXT NOT NULL, child_id TEXT NOT NULL, task_key TEXT NOT NULL, task_id TEXT NOT NULL,
    work_board_project_id TEXT NOT NULL, bb_project_id TEXT NOT NULL, parent_thread_id TEXT NOT NULL, role TEXT NOT NULL,
    local_id TEXT NOT NULL, request_digest TEXT NOT NULL, staffing INTEGER NOT NULL, PRIMARY KEY (attempt_id, reservation_id)
  );`);
  const grantHeader = db.prepare<[], { decisionId: string; decisionRevision: number; optionId: string; installedBy: string; installedAt: string }>(
    `SELECT decision_id AS decisionId, decision_revision AS decisionRevision, option_id AS optionId, installed_by AS installedBy,
      installed_at AS installedAt FROM active_card_operator_grant_v1 WHERE one = 1`);
  const grantPairs = db.prepare<[], Omit<OperatorGrantPair, "staffing"> & { staffing: number }>(`SELECT attempt_id AS attemptId,
    reservation_id AS reservationId, child_id AS childId, task_key AS taskKey, task_id AS taskId, work_board_project_id AS workBoardProjectId,
    bb_project_id AS bbProjectId, parent_thread_id AS parentThreadId, role, local_id AS localId, request_digest AS requestDigest, staffing
    FROM active_card_operator_grant_pair_v1 ORDER BY rowid`);
  const insertGrant = db.prepare("INSERT INTO active_card_operator_grant_v1 VALUES (1, ?, ?, ?, ?, ?)");
  const insertGrantPair = db.prepare("INSERT INTO active_card_operator_grant_pair_v1 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const readGrant = (): OperatorGrant | undefined => {
    const header = grantHeader.get();
    return header && { ...header, pairs: grantPairs.all().map(pair => ({ ...pair, staffing: pair.staffing === 1 })) };
  };
  const installGrant = db.transaction((grant: OperatorGrant) => {
    const existing = readGrant();
    if (existing) {
      // Written once: an identical install reads back as present, anything else is refused and changes nothing.
      const same = (a: OperatorGrant) => JSON.stringify({ ...a, installedBy: "", installedAt: "" });
      return same(existing) === same(grant) ? "present" as const : "different" as const;
    }
    insertGrant.run(grant.decisionId, grant.decisionRevision, grant.optionId, grant.installedBy, grant.installedAt);
    for (const pair of grant.pairs) {
      insertGrantPair.run(pair.attemptId, pair.reservationId, pair.childId, pair.taskKey, pair.taskId, pair.workBoardProjectId, pair.bbProjectId,
        pair.parentThreadId, pair.role, pair.localId, pair.requestDigest, pair.staffing ? 1 : 0);
    }
    return "installed" as const;
  });
  const cardRows = db.prepare<[string, string, string], ActiveCardRecord & { rowid: number }>(
    `${select.replace("SELECT ", "SELECT rowid, ")} WHERE task_id = ? OR (card_key = ? AND bb_project_id = ?)`);
  // Rows up to this one were bound by an earlier process; a reserve call of that process cannot be awaited by this one.
  const opened = { rowid: db.prepare<[], { rowid: number }>("SELECT COALESCE(MAX(rowid), 0) AS rowid FROM active_card_launches_v1").get()!.rowid, at: Date.now() };
  const preDispatch = db.prepare<[], ActiveCardRecord>(`${select} WHERE phase IN ('reserved','off') AND ${unfinished}`);
  const childRole = db.prepare<[string, string], { role: string }>(
    "SELECT role FROM active_card_launches_v1 WHERE bb_project_id = ? AND child_id = ? ORDER BY rowid DESC LIMIT 1",
  );
  return {
    bind,
    roleOf: (projectId: string, threadId: string) => childRole.get(projectId, threadId)?.role ?? null,
    byReservation: (attemptId: string, reservationId: string) => byReservation.get(attemptId, reservationId),
    preDispatch: () => preDispatch.all(),
    /** Every ledger row of one card (by task id, or by card key within the same project, like the start fence), with its insertion order. */
    cardRows: (taskId: string, cardKey: string, bbProjectId: string) => cardRows.all(taskId, cardKey, bbProjectId),
    /** The newest row when this process opened the ledger, and when; later rows may still have a reserve call in flight. */
    opened: () => opened,
    operatorGrant: readGrant,
    /** Audit only: a different verified operator resumed this unfinished close. A closed pair is never touched. */
    noteOperatorResumed: (attemptId: string, reservationId: string, by: string, at: string) => {
      const record = operatorClose.get(attemptId, reservationId);
      if (!record || record.state === "closed") return;
      const list = JSON.parse(record.resumed) as { by: string; at: string }[];
      if (list.some(entry => entry.by === by)) return;
      noteResumed.run(JSON.stringify([...list, { by, at }]), attemptId, reservationId);
    },
    installOperatorGrant: (grant: OperatorGrant) => installGrant(grant),
    operatorClose: (attemptId: string, reservationId: string) => operatorClose.get(attemptId, reservationId),
    authorizeOperatorClose: (record: Omit<OperatorCloseRecord, "state" | "closedAt" | "resumed" | "settleSent" | "history" | "evidenceSeq" | "refusedAt">) => {
      authorize.run(record.attemptId, record.reservationId, record.localId, record.decisionId, record.decisionRevision,
        record.optionId, record.operator, record.taskId, record.cardKey, record.workBoardProjectId, record.bbProjectId,
        record.parentThreadId, record.role, record.childId, record.facts, record.observed, record.staffing, record.authorizedAt, record.dispatchAt);
    },
    /** Work Board explicitly refused the settle, so nothing was released: the ordinary path may bind this launch again. */
    refuseOperatorClose: (attemptId: string, reservationId: string, sent: number, at: string) => refuseClose.run(at, attemptId, reservationId, sent).changes === 1,
    /** Counts one more settle send of an authorized close and returns the count, or undefined when it is not authorized. */
    sendOperatorClose: (attemptId: string, reservationId: string) =>
      sendClose.run(attemptId, reservationId).changes === 1 ? operatorClose.get(attemptId, reservationId)!.settleSent : undefined,
    /** The same close continues after such a refusal; ordinary binds are refused again until it finishes. */
    resumeOperatorClose: (attemptId: string, reservationId: string, snapshot: { observed: string; facts: string; staffing: string | null; at: string }) => {
      const record = operatorClose.get(attemptId, reservationId);
      if (!record || record.state !== "refused") return false;
      const history = [...JSON.parse(record.history) as object[], { seq: record.evidenceSeq, ended: "refused", refusedAt: record.refusedAt, archivedAt: snapshot.at,
        observed: JSON.parse(record.observed), facts: JSON.parse(record.facts), staffing: record.staffing === null ? null : JSON.parse(record.staffing) }];
      return resumeClose.run(snapshot.observed, snapshot.facts, snapshot.staffing, JSON.stringify(history), attemptId, reservationId).changes === 1;
    },
    releaseOperatorClose: (record: { localId: string; attemptId: string; reservationId: string; childId: string }, at: string) => {
      const released = releaseClosed.run(record.childId, record.localId, record.attemptId, record.reservationId).changes === 1;
      return released && finishClose.run(at, record.attemptId, record.reservationId).changes === 1;
    },
    findPending: (taskId: string, digest: string) => db.prepare<[string, string], ActiveCardRecord>(
      `${select} WHERE task_id = ? AND request_digest = ? AND phase = 'reserve_pending' AND ${unfinished} ORDER BY rowid DESC LIMIT 1`,
    ).get(taskId, digest),
    pending: () => pending.all(),
    unresolved: (taskId: string, attemptId: string) => {
      // While an approved operator close is awaiting its settle (spent, ambiguous included), the gate also covers the exact project and
      // card of that close, whatever the starting task's id, so a start with the same card key cannot reach reserve.
      const own = get.get(attemptId);
      const blocker = unresolved.get(taskId, attemptId) ?? (own ? closingScope.get(own.bbProjectId, own.cardKey, taskId, attemptId) : undefined);
      if (blocker) {
        if (!passedGate.has(attemptId)) markRefused.run(attemptId);
      } else {
        passedGate.add(attemptId);
        clearRefused.run(attemptId);
      }
      return blocker;
    },
    /** True when the gate let this attempt through in this activation, so a reserve call may be pending for it now. */
    passedGateThisActivation: (localId: string) => passedGate.has(localId),
    /** True while the latest check of this attempt refused it before any reserve call could be submitted. */
    refusedBeforeReserve: (localId: string) => refusedMark.get(localId) !== undefined,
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
    recordAdmission: (localId: string, reservationId: string | null, source: { sourceBranch: string; sourceCommit: string }) => {
      const recorded = recordAdmission.run(reservationId === null ? "off" : "reserved", reservationId,
        source.sourceBranch, source.sourceCommit, localId).changes === 1;
      // The row has left reserve_pending for good, and the gate mark is only asked about such rows. A write inside a
      // transaction can still roll back, so the mark stays then.
      if (recorded && !db.inTransaction) passedGate.delete(localId);
      return recorded;
    },
    claimDispatch: (attemptId: string, dispatchAt: string, marker: string) => claim.run(dispatchAt, marker, attemptId).changes === 1,
    recordToken: (attemptId: string, digest: string) => token.run(digest, attemptId).changes === 1,
    recordChild: (attemptId: string, childId: string) => bindChild(attemptId, childId),
    markUnknown: (attemptId: string) => unknown.run(attemptId).changes === 1,
  };
}
