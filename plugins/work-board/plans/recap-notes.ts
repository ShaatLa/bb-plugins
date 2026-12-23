import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RecapNote } from "../shared/contract";
import type { PlanNoteState } from "../shared/plan-notes";
import { recapNoteRecordProblem, type RecapNoteKind } from "../shared/recap-notes";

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

/** The owner's notes on saved Overviews, read and written only by export and import. */
export function createRecapNoteStore(db: Database) {
  const capturedNotes = (taskId: string): RecapNote[] =>
    db.prepare<[string], NoteRow>("SELECT * FROM task_recap_notes WHERE task_id = ? ORDER BY number").all(taskId).map(noteOf);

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

  return { capture, captureProject, restore };
}
