import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// The close keeps its durable records in the existing `active_card_audit` table, with no migration of its own. Two rows per pair, found by their exact `dedupe` key and path
// (never by the card, which a deletion would null out): the CLAIM, written once under the same compare-and-set that checks the attempt, which parks the owner's approval for the operator who claimed
// it (only the exact release spends it); and the COMPLETION, written once after both terminal records agree. Nothing in this plugin deletes an audit row (a project's deletion
// cascades, which also ends the card), the autoincrement `id` orders the rows, and a replay reads them and writes nothing.

export const CLOSE_PATH = "operator close";
export const claimKey = (attemptId: string) => `close-claim:${attemptId}`;
export const doneKey = (attemptId: string) => `close-done:${attemptId}`;
/** Written in the very transaction that releases the attempt through the approved close: it is what tells that release apart from any ordinary `child_stopped` of the same child. */
export const releaseKey = (attemptId: string) => `close-release:${attemptId}`;
export const resumeKey = (attemptId: string) => `close-resume:${attemptId}`;

/** What the claim recorded when it was written: the exact facts a later settlement must still find true. */
const snapshotSchema = z.object({
  v: z.literal(1),
  decision: z.string(), revision: z.number().int(), option: z.string(),
  operator: z.string().regex(/^thr_/), standing: z.literal("manager"),
  key: z.string(), taskId: z.string(), attemptId: z.string(), reservationId: z.string(), child: z.string().regex(/^thr_/),
  /** The attempt row's `updated_at` when it was read: an unchanged row is part of every later check. */
  row: z.string(),
  /** The original dispatch marker Spawn Gate's `verify` returned for this exact attempt: the child's attach must be strictly after it, now and at the settlement. */
  dispatchAt: z.string(),
  /** Work Board's own journal for the exact child, as read: the attach, the completed turn and the missing detach, in order. */
  activity: z.tuple([z.string(), z.string(), z.string()]),
}).strict();
export type CloseSnapshot = z.infer<typeof snapshotSchema>;

export interface CloseRow { id: number; at: string; actor: string; taskId: string | null; outcome: string; cause: string }

const rowsOf = (db: Database, key: string): CloseRow[] =>
  db.prepare<[string, string], { id: number; at: string; actor: string; task_id: string | null; outcome: string; cause: string }>("SELECT id, at, actor, task_id, outcome, cause FROM active_card_audit WHERE path=? AND dedupe=? ORDER BY id")
    .all(CLOSE_PATH, key).map((row) => ({ id: row.id, at: row.at, actor: row.actor, taskId: row.task_id, outcome: row.outcome, cause: row.cause }));

/** The one stored row of a key, `undefined` when none, and `"ambiguous"` when more than one exists (never read as either). */
export function readOne(db: Database, key: string): CloseRow | undefined | "ambiguous" {
  const rows = rowsOf(db, key);
  return rows.length > 1 ? "ambiguous" : rows[0];
}

const BODY_SEPARATOR = "\n";
/** A readable sentence, then the exact snapshot as one JSON line the claim is read back from. */
export const encodeCause = (text: string, snapshot: CloseSnapshot) => `${text}${BODY_SEPARATOR}${JSON.stringify(snapshot)}`;
export function decodeSnapshot(cause: string): CloseSnapshot | undefined {
  const line = cause.slice(cause.lastIndexOf(BODY_SEPARATOR) + 1);
  try {
    const parsed = snapshotSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/**
 * What the release transaction verified and stored with the release marker: the journal records of the child (their ids) and the three facts read from them. After the release is committed
 * the completion uses this snapshot, not the live journal, so a journal that moves afterwards cannot change what Spawn Gate is told or stop the close from converging.
 */
const fact = z.object({ at: z.string(), source: z.string() }).strict();
const releaseSnapshotSchema = z.object({
  v: z.literal(1),
  activity: z.tuple([z.string(), z.string(), z.string()]),
  facts: z.object({ attachedAt: fact, finalMessageAt: fact, detachedMissingAt: fact }).strict(),
}).strict();
export type ReleaseSnapshot = z.infer<typeof releaseSnapshotSchema>;
export const encodeRelease = (text: string, snapshot: ReleaseSnapshot) => `${text}${BODY_SEPARATOR}${JSON.stringify(snapshot)}`;
export function decodeRelease(cause: string): ReleaseSnapshot | undefined {
  const line = cause.slice(cause.lastIndexOf(BODY_SEPARATOR) + 1);
  try {
    const parsed = releaseSnapshotSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/** Inserts the claim; call it inside the transaction that has just checked the attempt and found no claim. */
export function writeClaim(db: Database, input: { projectId: string; taskId: string; taskKey: string; operator: string; attemptId: string; text: string; snapshot: CloseSnapshot }): void {
  db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(input.projectId, input.taskId, input.taskKey, new Date().toISOString(), CLOSE_PATH, input.operator, "held", null, null, encodeCause(input.text, input.snapshot), claimKey(input.attemptId));
}
/** Inserts the completion once; false when it already exists. Call it inside a transaction. */
export function writeCompletion(db: Database, input: { projectId: string; taskId: string; taskKey: string; operator: string; attemptId: string; text: string }): boolean {
  if (readOne(db, doneKey(input.attemptId)) !== undefined) return false;
  db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(input.projectId, input.taskId, input.taskKey, new Date().toISOString(), CLOSE_PATH, input.operator, "reservation_released", null, null, input.text, doneKey(input.attemptId));
  return true;
}

/**
 * Who may carry the parked or released-awaiting close on right now: the original claimant, or the latest current operator who resumed it (each resume is its own audit row naming the
 * resumer; the claim row, and the operator Spawn Gate stored, never change). Settlement and every retry check the standing of this one.
 */
export function authorizedActor(db: Database, attemptId: string, claimant: string): string {
  const row = db.prepare<[string, string], { actor: string }>("SELECT actor FROM active_card_audit WHERE path=? AND dedupe=? ORDER BY id DESC LIMIT 1").get(CLOSE_PATH, resumeKey(attemptId));
  return row?.actor ?? claimant;
}
/** Records that the current verified operator resumes the close; call it inside the transaction that checked the standing. No row when it is already the one who may carry it on. */
export function writeResume(db: Database, input: { projectId: string; taskId: string; taskKey: string; actor: string; attemptId: string; claimant: string }): boolean {
  if (authorizedActor(db, input.attemptId, input.claimant) === input.actor) return false;
  db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(input.projectId, input.taskId, input.taskKey, new Date().toISOString(), CLOSE_PATH, input.actor, "held", null, null, `${input.actor} resumes the exact owner-approved close of ${input.taskKey} attempt ${input.attemptId} started by ${input.claimant}; the decision, the grant and the claim are unchanged and nothing is spent by resuming`, resumeKey(input.attemptId));
  return true;
}

/** Whether the attempt was released by this owner-approved close (its marker exists), not by any ordinary path. */
export function releasedByClose(db: Database, attemptId: string): boolean {
  const row = readOne(db, releaseKey(attemptId));
  return row !== undefined && row !== "ambiguous";
}
