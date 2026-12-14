import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { currentStay } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// What a repeating queue reminder may say again. A head is repeated only when something about it changed for the manager: it was not among the heads the
// manager's latest admitted digest saw (another card, stay or executor queue; a card that left and came back included), or a verified capacity-blocked ->
// eligible transition of the same identity bumped its generation past the one an admitted digest consumed. The state lives in `queue_head_states`, apart from the idle episode, so work, an ended episode or a restart
// cannot reset it.

/** One queue head: the queue (an executor thread or the start queue), the card and its stay. */
export interface HeadId { queue: string; taskId: string; stay: string | null }
const keyOf = (head: HeadId) => `${head.queue}|${head.taskId}|${head.stay}`;
/** The heads a read proved: `eligible` could start now, `blocked` was waiting only for capacity (the host's room or the project's active-card limit). */
export interface HeadFacts { eligible: (HeadId & { proof?: () => boolean })[]; blocked: (HeadId & { proof?: () => boolean })[] }

const RETENTION_DAYS = 120;
const DAY_MS = 86_400_000;

interface StateRow { eligibility: "blocked" | "eligible"; generation: number; notified_generation: number | null; observed_at: string }
const stateOf = (db: Database, projectId: string, recipient: string, head: HeadId) =>
  db.prepare<[string, string, string, string, string], StateRow>("SELECT eligibility, generation, notified_generation, observed_at FROM queue_head_states WHERE project_id=? AND recipient=? AND queue=? AND task_id=? AND stay_id=?")
    .get(projectId, recipient, head.queue, head.taskId, head.stay!);

/** The generation of a head's verified capacity transitions (0 when none was seen); what a digest naming it carries as its snapshot. */
export const generationOf = (db: Database, projectId: string, recipient: string, head: HeadId): number => (head.stay ? stateOf(db, projectId, recipient, head)?.generation ?? 0 : 0);

/**
 * Writes what a read proved about the heads, for the recipient that is told. A head seen for the first time is stored as it was seen (no change);
 * a blocked head that is now eligible gains one generation; the same state again changes nothing. Heads the read could not verify are not passed
 * in, so their earlier state stands. The caller has just checked that every identity still stands.
 */
export function recordHeadFacts(db: Database, projectId: string, recipient: string, facts: HeadFacts, at: string): void {
  db.transaction(() => {
    const put = (head: HeadId, next: "blocked" | "eligible") => {
      if (!head.stay) return;
      const row = stateOf(db, projectId, recipient, head);
      if (!row) {
        db.prepare<[string, string, string, string, string, string, string]>("INSERT INTO queue_head_states(project_id, recipient, queue, task_id, stay_id, eligibility, observed_at) VALUES (?,?,?,?,?,?,?)")
          .run(projectId, recipient, head.queue, head.taskId, head.stay, next, at);
      } else if (row.eligibility !== next) {
        const transition = row.eligibility === "blocked" && next === "eligible" ? 1 : 0;
        db.prepare<[string, number, string, string, string, string, string, string]>("UPDATE queue_head_states SET eligibility=?, generation=generation+?, observed_at=? WHERE project_id=? AND recipient=? AND queue=? AND task_id=? AND stay_id=?")
          .run(next, transition, at, projectId, recipient, head.queue, head.taskId, head.stay);
      } else if (row.observed_at.slice(0, 10) !== at.slice(0, 10)) {
        db.prepare<[string, string, string, string, string, string]>("UPDATE queue_head_states SET observed_at=? WHERE project_id=? AND recipient=? AND queue=? AND task_id=? AND stay_id=?")
          .run(at, projectId, recipient, head.queue, head.taskId, head.stay);
      }
    };
    for (const head of facts.blocked) put(head, "blocked");
    for (const head of facts.eligible) put(head, "eligible");
    // Only an identity that can no longer qualify is pruned: an old row whose card left that queue or began a new stay. A card still waiting in its stay keeps
    // its state and generation, however long a read of its capacity has failed.
    const cutoff = new Date(Date.parse(at) - RETENTION_DAYS * DAY_MS).toISOString();
    const old = db.prepare<[string, string], { queue: string; task_id: string; stay_id: string }>("SELECT DISTINCT queue, task_id, stay_id FROM queue_head_states WHERE project_id=? AND observed_at<?").all(projectId, cutoff);
    for (const row of old) {
      const stay = currentStay(db, row.task_id);
      if (stay?.stay === row.stay_id && stay.threadId === row.queue) continue;
      db.prepare<[string, string, string, string, string]>("DELETE FROM queue_head_states WHERE project_id=? AND queue=? AND task_id=? AND stay_id=? AND observed_at<?").run(projectId, row.queue, row.task_id, row.stay_id, cutoff);
    }
  })();
}

/**
 * The heads the recipient's latest admitted digest saw ready (`ready`, or the heads it named when it predates `ready`), as keys; null when the recipient
 * was never sent an admitted digest. This is the baseline for identity changes: a head absent from it is new to the manager, whether it is another card or
 * a card that left and came back.
 */
export function lastAdmittedHeads(db: Database, projectId: string, recipient: string): HeadId[] | null {
  const row = db.prepare<[string, string], { detail: string }>("SELECT detail FROM queue_digests WHERE project_id=? AND recipient=? AND state='sent' AND admitted_at IS NOT NULL ORDER BY admitted_at DESC, created_at DESC LIMIT 1").get(projectId, recipient);
  if (!row) return null;
  const detail = JSON.parse(row.detail) as { heads?: HeadId[]; ready?: HeadId[] };
  return (detail.ready ?? detail.heads ?? []).map(({ queue, taskId, stay }) => ({ queue, taskId, stay }));
}
export function lastAdmittedSnapshot(db: Database, projectId: string, recipient: string): Set<string> | null {
  const heads = lastAdmittedHeads(db, projectId, recipient);
  return heads ? new Set(heads.map(keyOf)) : null;
}

/**
 * What a digest records as seen by the recipient: the heads it names, plus the verified ready heads the recipient had already been told about (its previous
 * admitted baseline), plus the previous admitted entries of the queues this read could not verify. A head that was only cooling, reminded to someone else (a
 * previous manager), is not in the recipient's baseline and stays new to it; an unreadable queue keeps its earlier baseline, so a partial digest does not make
 * its heads look new when the queue can be read again.
 */
export function readySnapshot(db: Database, projectId: string, recipient: string, verified: readonly HeadId[], named: readonly HeadId[], unreadableQueues: readonly string[]): HeadId[] {
  const before = lastAdmittedHeads(db, projectId, recipient) ?? [];
  const told = new Set([...named, ...before].map(keyOf));
  const now = verified.filter((head) => told.has(keyOf(head))).map(({ queue, taskId, stay }) => ({ queue, taskId, stay }));
  if (!unreadableQueues.length) return now;
  const kept = before.filter((head) => unreadableQueues.includes(head.queue) && !now.some((other) => keyOf(other) === keyOf(head)));
  return [...now, ...kept];
}

/**
 * Whether a repeat reminder has something new to say about this head to this recipient: it was not among the heads the recipient's latest admitted digest
 * saw (a new head, a new stay, another executor queue, a card that came back, a new manager), or a capacity-blocked -> eligible transition was verified
 * after the generation an admitted digest consumed and the head is eligible now. A head with no stay cannot be told apart from a replacement and always
 * qualifies. The interval is a cooldown the caller applies; elapsed time alone never qualifies a head. `snapshot` is `lastAdmittedSnapshot`.
 */
export function qualifies(db: Database, projectId: string, recipient: string, head: HeadId, snapshot: Set<string> | null): boolean {
  if (!head.stay || !snapshot || !snapshot.has(keyOf(head))) return true;
  const row = stateOf(db, projectId, recipient, head);
  return row?.eligibility === "eligible" && row.generation > (row.notified_generation ?? 0);
}

/**
 * Records that a digest naming these heads was admitted to the recipient, with the generation each carried: only now is a transition consumed, and only
 * up to the snapshot the notice included, so a transition verified after it was written still qualifies.
 */
export function consumeGenerations(db: Database, projectId: string, recipient: string, heads: readonly (HeadId & { generation?: number })[], at: string): void {
  for (const head of heads) {
    if (!head.stay) continue;
    const generation = head.generation ?? 0;
    db.prepare<[string, string, string, string, string, number, number, string, number]>(
      `INSERT INTO queue_head_states(project_id, recipient, queue, task_id, stay_id, eligibility, generation, notified_generation, observed_at) VALUES (?,?,?,?,?,'eligible',?,?,?)
       ON CONFLICT(project_id, recipient, queue, task_id, stay_id) DO UPDATE SET notified_generation=MAX(COALESCE(notified_generation, -1), ?)`)
      .run(projectId, recipient, head.queue, head.taskId, head.stay, generation, generation, at, generation);
  }
}
