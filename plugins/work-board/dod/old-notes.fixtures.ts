/** Test support: runs a Definition of done change and rewrites its note into the form written before archive v48. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { changeDod, readDod, setDodChecked, type DodChange } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const rewrite = (db: Database, taskId: string, body: string) =>
  db.prepare("UPDATE comments SET body=? WHERE rowid=(SELECT MAX(rowid) FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Definition of done %')").run(body, taskId);

export function oldChange(db: Database, store: TasksStore, taskId: string, change: DodChange, actor = "You"): void {
  const before = readDod(db, taskId)!.items;
  const after = changeDod(db, store, taskId, change, actor).items;
  rewrite(db, taskId, `Definition of done ${change.operation} by ${actor}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
}

export function oldMark(db: Database, store: TasksStore, taskId: string, id: string, checked: boolean, detail: string, actor = "You"): void {
  const { text } = readDod(db, taskId)!.items.find(item => item.id === id)!;
  setDodChecked(db, store, taskId, id, checked, detail, actor);
  rewrite(db, taskId, `Definition of done ${checked ? "checked" : "unchecked"} by ${actor}: item ${id} ${JSON.stringify(text)}; ${checked ? "evidence" : "reason"}: ${detail}`);
}
