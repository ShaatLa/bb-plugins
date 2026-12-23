import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parseDodNote, undoDodNote, type DodNote } from "../dod/journal";
import { dodJournalIds, readDod } from "../dod/store";
import { questionSchema, type Comment } from "../shared/contract";
import { parseSmokeNote } from "../shared/smoke-note";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * What a short note is about, by comment id: the item text a mark was made on, and the prompt of the question revision a
 * smoke test ran against, which also splits an old smoke note's excerpt from its text. A note whose subject cannot be established has no entry.
 */
export function noteSubjects(db: Database, taskId: string, comments: readonly Comment[]): Map<string, string> {
  const subjects = new Map<string, string>();
  const system = new Map(comments.filter(comment => comment.kind === "system").map(comment => [comment.id, comment]));
  let items = readDod(db, taskId)?.items;
  if (items) {
    try {
      // Walk back from the current list, in journal order, to the list each mark was made on.
      const journal = dodJournalIds(db, taskId).flatMap(id => system.get(id) ?? []);
      const notes: (DodNote | null)[] = journal.map(comment => parseDodNote(comment.body));
      for (let i = notes.length - 1; i > 0; i--) {
        const note = notes[i];
        if (!note) break;
        if (note.kind === "mark" && note.text === null) {
          const item = items.find(candidate => candidate.id === note.id);
          if (item) subjects.set(journal[i]!.id, item.text);
        }
        items = undoDodNote(items, note, notes[i - 1] ?? null);
      }
    } catch {
      // A journal that cannot be read names no item: the feed shows the number.
    }
  }
  const question = db.prepare<[string, string], { payload: string }>("SELECT payload FROM task_questions WHERE id=? AND task_id=?");
  for (const comment of system.values()) {
    const smoke = parseSmokeNote(comment.body);
    if (!smoke) continue;
    const row = question.get(smoke.checkId, taskId);
    const saved = row && questionSchema.safeParse(JSON.parse(row.payload)).data;
    const prompt = saved && (saved.revision === smoke.revision ? saved : saved.history.find(entry => entry.revision === smoke.revision))?.prompt;
    if (prompt) subjects.set(comment.id, prompt);
  }
  return subjects;
}
