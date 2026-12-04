import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { createUlid } from "../db/store";
import type { CreateRecapNoteInput, PlanAuthor, RecapNote } from "../shared/contract";
import { PLAN_NOTE_BODY_MAX, PLAN_NOTE_CONTEXT_MAX, PLAN_NOTE_QUOTE_MAX, type PlanNoteState } from "../shared/plan-notes";
import { buildAnchor, fold, markdownPlainText, resolveAnchor } from "../shared/plan-anchor";
import { RECAP_NOTE_KINDS, recapNoteLabel, recapNoteRecordProblem, type RecapNoteKind } from "../shared/recap-notes";
import { assertNoSecrets } from "../shared/secret-guard.js";
import { assertPlanning, PlanError } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

interface NoteRow {
  id: string;
  task_id: string;
  number: number;
  kind: RecapNoteKind;
  exact: string;
  prefix: string;
  suffix: string;
  made_on_revision: number;
  body: string;
  state: PlanNoteState;
  sent_in_revision: number | null;
  sent_at: string | null;
  reply: string | null;
  reply_by: string | null;
  replied_at: string | null;
  addressed_in_revision: number | null;
  author_name: string;
  created_at: string;
  updated_at: string;
}
interface RecapRow {
  recap_body: string | null;
  recap_revision: number;
}
export interface RecapSendReceipt {
  outcome: string;
  delivery: "pending" | "sent" | "failed" | "no_thread";
}

/** A note as it is stored in an export: the task is the record that holds it. */
export type CapturedRecapNote = Omit<RecapNote, "taskId">;

const noteOf = (row: NoteRow): RecapNote => ({
  id: row.id,
  taskId: row.task_id,
  number: row.number,
  kind: row.kind,
  exact: row.exact,
  prefix: row.prefix,
  suffix: row.suffix,
  madeOnRevision: row.made_on_revision,
  body: row.body,
  state: row.state,
  sentInRevision: row.sent_in_revision,
  sentAt: row.sent_at,
  reply: row.reply,
  replyBy: row.reply_by,
  repliedAt: row.replied_at,
  addressedInRevision: row.addressed_in_revision,
  authorName: row.author_name,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const capturedOf = ({ taskId: _taskId, ...note }: RecapNote): CapturedRecapNote => note;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * The opaque token of a set of drafts: their ids, order and the persisted content a send would carry. A send presents it, so a draft
 * added, edited, deleted or sent from another view since the owner looked makes the send a mismatch instead of a surprise.
 */
export const draftToken = (rows: ReadonlyArray<Pick<NoteRow, "id" | "number" | "kind" | "exact" | "prefix" | "suffix" | "made_on_revision" | "body" | "updated_at">>) =>
  sha(rows.map((row) => [row.id, row.number, row.kind, row.exact, row.prefix, row.suffix, row.made_on_revision, row.body, row.updated_at])).slice(0, 32);

/** The key of a send: the displayed pair, the draft token, the ordered ids and the normalized optional comment. */
export const sendReceiptKey = (input: { pair: unknown; token: string; ids: readonly string[]; comment: string | null }) =>
  sha([input.pair, input.token, input.ids, input.comment?.trim() || null]);

/**
 * The owner's notes on a Recap: draft → sent → addressed → resolved, and reopened to draft. The owner writes them through the app; the
 * session that updates the Recap answers them. The send itself (`commitSend`) runs inside the caller's transaction, which is the owner's
 * Recap decision, so the notes and the decision are one commit.
 */
export function createRecapNoteStore(db: Database, tasks: TasksStore) {
  function requireEditable(taskId: string) {
    const task = tasks.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    assertPlanning(tasks, task);
    if (task.archivedAt) throw new PlanError("plan_archived", `${task.key} is archived; restore the task before changing its Overview notes`);
    return task;
  }
  const recapRow = (taskId: string) => db.prepare<[string], RecapRow>("SELECT recap_body, recap_revision FROM task_plans WHERE task_id = ?").get(taskId);
  const noteRow = (noteId: string) => db.prepare<[string], NoteRow>("SELECT * FROM task_recap_notes WHERE id = ?").get(noteId);
  function requireNote(noteId: string) {
    const row = noteRow(noteId);
    if (!row) throw new PlanError("plan_invalid", `Overview note not found: ${noteId}`);
    return { row, task: requireEditable(row.task_id) };
  }
  const fresh = (noteId: string) => noteOf(noteRow(noteId)!);
  const draftRows = (taskId: string) => db.prepare<[string], NoteRow>("SELECT * FROM task_recap_notes WHERE task_id = ? AND state = 'draft' ORDER BY number").all(taskId);
  const allRows = (taskId: string) => db.prepare<[string], NoteRow>("SELECT * FROM task_recap_notes WHERE task_id = ? ORDER BY number").all(taskId);
  const comment = (taskId: string, authorName: string, body: string) => tasks.createComment({ taskId, kind: "system", authorName, body });

  /** Every note of a task without the planning check, for export and import. */
  const capturedNotes = (taskId: string): RecapNote[] => allRows(taskId).map(noteOf);

  function list(taskId: string) {
    const task = tasks.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    assertPlanning(tasks, task);
    return { notes: capturedNotes(taskId), token: draftToken(draftRows(taskId)), revision: recapRow(taskId)?.recap_revision ?? 0 };
  }

  function guardText(body: string, kind: RecapNoteKind) {
    if (body.length > PLAN_NOTE_BODY_MAX) throw new PlanError("plan_invalid", `A note is at most ${PLAN_NOTE_BODY_MAX} characters`);
    if (kind === "comment" && body.trim() === "") throw new PlanError("plan_invalid", "A comment needs text");
    assertNoSecrets(body, "recap note");
  }

  const create = db.transaction((input: CreateRecapNoteInput & { authorName: string }): RecapNote => {
    const task = requireEditable(input.taskId);
    if (!(RECAP_NOTE_KINDS as readonly string[]).includes(input.kind)) throw new PlanError("plan_invalid", "A Overview note is a comment or a removal");
    if (tasks.getProject(task.projectId)?.strictPlanning !== "on") throw new PlanError("plan_state", `${task.key}: the project does not use strict planning, so there is no Overview to annotate`);
    const recap = recapRow(input.taskId);
    if (!recap?.recap_body?.trim() || recap.recap_revision !== input.revision)
      throw new PlanError("stale_recap", `The Overview of ${task.key} changed: ${recap?.recap_body?.trim() ? `it is r${recap.recap_revision} now, not r${input.revision}` : "it has none now"}. Select the passage again.`);
    const quote = input.exact;
    if (quote.trim() === "") throw new PlanError("plan_invalid", "A note on a passage needs the selected text");
    if (quote.length > PLAN_NOTE_QUOTE_MAX) throw new PlanError("plan_invalid", `The quote is at most ${PLAN_NOTE_QUOTE_MAX} characters`);
    const prefix = input.prefix ?? "";
    const suffix = input.suffix ?? "";
    if (prefix.length > PLAN_NOTE_CONTEXT_MAX || suffix.length > PLAN_NOTE_CONTEXT_MAX) throw new PlanError("plan_invalid", `The quote context is at most ${PLAN_NOTE_CONTEXT_MAX} characters`);
    const body = input.body ?? "";
    guardText(body, input.kind);
    assertNoSecrets(quote, "recap note quote");
    assertNoSecrets(prefix, "recap note context");
    assertNoSecrets(suffix, "recap note context");
    // The passage must be on the current Recap exactly once (or once by its exact context): the same full-text projection the CLI and the
    // list place notes on. What is stored is that text's own quote and context, never the client's copy of the visible page.
    const projection = fold(markdownPlainText(recap.recap_body));
    const span = resolveAnchor(projection, { exact: quote, prefix, suffix }, { strict: true });
    if (!span) {
      const wanted = fold(quote).folded;
      throw new PlanError("plan_invalid", wanted && projection.folded.includes(wanted) ? `The quote occurs more than once in the Overview of ${task.key} and its context does not tell which: select a longer passage` : `The quote is not in the current Overview of ${task.key}: select the passage again`);
    }
    const anchor = buildAnchor(projection.source, span.start, span.end);
    if (!anchor || anchor.exact.length > PLAN_NOTE_QUOTE_MAX) throw new PlanError("plan_invalid", `The quote must be 1–${PLAN_NOTE_QUOTE_MAX} characters`);
    const number = db.prepare<[string], { next: number }>("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM task_recap_notes WHERE task_id = ?").get(input.taskId)!.next;
    const id = createUlid();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO task_recap_notes (id, task_id, number, kind, exact, prefix, suffix, made_on_revision, body, state, author_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
    ).run(id, input.taskId, number, input.kind, anchor.exact, anchor.prefix, anchor.suffix, input.revision, body.trim(), input.authorName, now, now);
    return fresh(id);
  });

  const update = db.transaction((noteId: string, body: string): RecapNote => {
    const { row } = requireNote(noteId);
    if (row.state !== "draft") throw new PlanError("plan_state", `${recapNoteLabel(row.number)} was already sent and can no longer be edited`);
    guardText(body, row.kind);
    db.prepare("UPDATE task_recap_notes SET body = ?, updated_at = ? WHERE id = ?").run(body.trim(), new Date().toISOString(), noteId);
    return fresh(noteId);
  });

  const remove = db.transaction((noteId: string): string => {
    const { row } = requireNote(noteId);
    if (row.state !== "draft") throw new PlanError("plan_state", `${recapNoteLabel(row.number)} was already sent and can no longer be deleted`);
    db.prepare("DELETE FROM task_recap_notes WHERE id = ?").run(noteId);
    return row.task_id;
  });

  /**
   * The owner resolves a sent or answered note, or reopens an answered or resolved one as a draft. A reopened note keeps its R-number,
   * quote, revision and the session's reply; its live send and answer markers are cleared (the send stays in the card's history), and it
   * goes out again, and blocks approval, until then.
   */
  const setState = db.transaction((noteId: string, state: "resolved" | "draft"): RecapNote => {
    const { row, task } = requireNote(noteId);
    const label = recapNoteLabel(row.number);
    if (row.state === state) return noteOf(row);
    const now = new Date().toISOString();
    if (state === "resolved") {
      if (row.state === "draft") throw new PlanError("plan_state", `${label} is a draft; send it, or delete it`);
      db.prepare("UPDATE task_recap_notes SET state = 'resolved', updated_at = ? WHERE id = ?").run(now, noteId);
    } else {
      if (row.state === "sent") throw new PlanError("plan_state", `${label} is waiting for the session's answer`);
      db.prepare("UPDATE task_recap_notes SET state = 'draft', sent_in_revision = NULL, sent_at = NULL, addressed_in_revision = NULL, updated_at = ? WHERE id = ?").run(now, noteId);
      comment(row.task_id, "You", `${task.key} Overview note ${label} reopened as a draft (it was sent on r${row.sent_in_revision})`);
    }
    return fresh(noteId);
  });

  /** The session answers a sent or answered note; `addressed` records that the current Recap revision answers it. Never for an unsent or resolved note. */
  const reply = db.transaction((input: { taskId: string; number: number; body: string; addressed: boolean; author: PlanAuthor }): RecapNote => {
    const task = requireEditable(input.taskId);
    if (input.author.kind === "person") throw new PlanError("plan_invalid", `${task.key}: the owner writes Overview notes; the session that updates the Overview answers them`);
    const recap = recapRow(input.taskId);
    if (!recap) throw new PlanError("plan_invalid", `${task.key} has no plan, so no Overview notes`);
    const row = db.prepare<[string, number], NoteRow>("SELECT * FROM task_recap_notes WHERE task_id = ? AND number = ?").get(input.taskId, input.number);
    const label = recapNoteLabel(input.number);
    if (!row) {
      const known = capturedNotes(input.taskId).filter((note) => note.state === "sent" || note.state === "addressed").map((note) => recapNoteLabel(note.number));
      throw new PlanError("plan_invalid", `${task.key} has no Overview note ${label}${known.length ? `; sent notes: ${known.join(", ")}` : ""}`);
    }
    if (row.state === "draft") throw new PlanError("plan_state", `${label} has not been sent to you yet`);
    if (row.state === "resolved") throw new PlanError("plan_state", `${label} was resolved by the owner`);
    if (input.body.trim() === "") throw new PlanError("plan_invalid", "A reply needs text");
    if (input.body.length > PLAN_NOTE_BODY_MAX) throw new PlanError("plan_invalid", `A reply is at most ${PLAN_NOTE_BODY_MAX} characters`);
    assertNoSecrets(input.body, "recap note reply");
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE task_recap_notes SET reply = ?, reply_by = ?, replied_at = ?, updated_at = ?,
         state = CASE WHEN ? THEN 'addressed' ELSE state END,
         addressed_in_revision = CASE WHEN ? THEN ? ELSE addressed_in_revision END
       WHERE id = ?`,
    ).run(input.body.trim(), input.author.name, now, now, input.addressed ? 1 : 0, input.addressed ? 1 : 0, recap.recap_revision, row.id);
    return fresh(row.id);
  });

  /** The number of the owner's drafts of a card, unsent ones of every revision included. */
  const draftCount = (taskId: string): number => db.prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM task_recap_notes WHERE task_id = ? AND state = 'draft'").get(taskId)!.count;

  /** The first outcome of an identical send, or null. Looked up before the live drafts are validated. */
  const findReceipt = (taskId: string, key: string): RecapSendReceipt | null =>
    db.prepare<[string, string], RecapSendReceipt>("SELECT outcome, delivery FROM task_recap_send_receipts WHERE task_id = ? AND key = ?").get(taskId, key) ?? null;

  /**
   * Inside the caller's transaction: checks the token and that `ids` are exactly the live drafts, reads the notes from storage in that
   * order and marks them sent on `revision`. A mismatch changes nothing and tells the owner to refresh. Note text in the request is never
   * trusted: only ids are. Returns the notes as sent.
   */
  function commitSend(taskId: string, input: { revision: number; token: string; ids: readonly string[] }): RecapNote[] {
    const task = requireEditable(taskId);
    const recap = recapRow(taskId);
    if (!recap?.recap_body?.trim() || recap.recap_revision !== input.revision)
      throw new PlanError("stale_recap", `The Overview of ${task.key} changed: ${recap?.recap_body?.trim() ? `it is r${recap.recap_revision} now, not r${input.revision}` : "it has none now"}. Read it again before sending notes.`);
    const drafts = draftRows(taskId);
    const mismatch = () => new PlanError("plan_conflict", `The Overview notes of ${task.key} changed since you loaded them. Refresh the page and send again; your drafts are kept.`);
    if (draftToken(drafts) !== input.token) throw mismatch();
    const ids = new Set(input.ids);
    if (ids.size !== input.ids.length || ids.size !== drafts.length || drafts.some((row) => !ids.has(row.id))) throw mismatch();
    const byId = new Map(drafts.map((row) => [row.id, row]));
    const now = new Date().toISOString();
    const mark = db.prepare("UPDATE task_recap_notes SET state = 'sent', sent_in_revision = ?, sent_at = ?, updated_at = ? WHERE id = ?");
    for (const id of input.ids) mark.run(input.revision, now, now, id);
    return input.ids.map((id) => fresh(byId.get(id)!.id));
  }

  /** Stores the outcome of a send, in the transaction that made it, as pending delivery. */
  function saveReceipt(taskId: string, key: string, outcome: string) {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO task_recap_send_receipts (task_id, key, outcome, delivery, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)").run(taskId, key, outcome, now, now);
  }
  function setReceiptDelivery(taskId: string, key: string, delivery: RecapSendReceipt["delivery"]) {
    db.prepare("UPDATE task_recap_send_receipts SET delivery = ?, updated_at = ? WHERE task_id = ? AND key = ?").run(delivery, new Date().toISOString(), taskId, key);
  }

  /** Every note of a project in one statement, for export. */
  function captureProject(projectId: string): Map<string, CapturedRecapNote[]> {
    const result = new Map<string, CapturedRecapNote[]>();
    for (const row of db
      .prepare<[string], NoteRow>("SELECT n.* FROM task_recap_notes n JOIN tasks t ON t.id = n.task_id WHERE t.project_id = ? ORDER BY n.task_id, n.number")
      .all(projectId)) {
      const notes = result.get(row.task_id) ?? [];
      notes.push(capturedOf(noteOf(row)));
      result.set(row.task_id, notes);
    }
    return result;
  }
  const capture = (taskId: string): CapturedRecapNote[] => capturedNotes(taskId).map(capturedOf);

  /**
   * Replaces a task's notes with imported ones, after checking them against the card's Recap revision. The task's send receipts go with
   * the notes they described: an import never replays a send.
   */
  function restore(taskId: string, notes: readonly CapturedRecapNote[], revision: number): void {
    const problem = recapNoteRecordProblem(notes, revision);
    if (problem) throw new Error(`Import conflict: Overview notes of ${taskId}: ${problem}`);
    db.prepare("DELETE FROM task_recap_notes WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_recap_send_receipts WHERE task_id = ?").run(taskId);
    const insert = db.prepare(
      `INSERT INTO task_recap_notes (id, task_id, number, kind, exact, prefix, suffix, made_on_revision, body, state, sent_in_revision, sent_at, reply, reply_by, replied_at, addressed_in_revision, author_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const n of notes)
      insert.run(n.id, taskId, n.number, n.kind, n.exact, n.prefix, n.suffix, n.madeOnRevision, n.body, n.state, n.sentInRevision, n.sentAt, n.reply, n.replyBy, n.repliedAt, n.addressedInRevision, n.authorName, n.createdAt, n.updatedAt);
  }

  /** The key of a send: the displayed pair, the token, the ordered ids and the normalized comment. */
  const sendKey = sendReceiptKey;
  /** The notes a receipt's first send contained, in the order sent, as they are stored now. */
  function receiptNotes(taskId: string, receipt: RecapSendReceipt): RecapNote[] {
    const ids = (JSON.parse(receipt.outcome) as { ids?: string[] }).ids ?? [];
    const byId = new Map(capturedNotes(taskId).map((note) => [note.id, note]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  return { list, create, update, remove, setState, reply, draftCount, sendKey, receiptNotes, findReceipt, commitSend, saveReceipt, setReceiptDelivery, capture, captureProject, restore };
}

export type RecapNoteStore = ReturnType<typeof createRecapNoteStore>;
