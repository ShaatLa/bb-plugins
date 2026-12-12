import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { isClosedStatus } from "../shared/workflow-policy";
import { normalizeDodItems, normalizeDodText } from "./text";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type DodItem = { id: string; text: string; checked: boolean };
export type DodView = { frozen: boolean; items: DodItem[] };
export type DodChange = { operation: "add"; text: string } | { operation: "edit"; id: string; text: string } | { operation: "remove"; id: string } | { operation: "reorder"; ids: string[] };

export function readDod(db: Database, taskId: string): DodView | null {
  const row = db.prepare<[string], { frozen: number }>("SELECT frozen FROM task_dod WHERE task_id=?").get(taskId);
  if (!row) return null;
  const items = db.prepare<[string], { id: string; text: string; checked: number }>("SELECT id,text,checked FROM task_dod_items WHERE task_id=? ORDER BY position").all(taskId);
  return { frozen: !!row.frozen, items: items.map(item => ({ ...item, checked: !!item.checked })) };
}

/** Runs in the creation transaction, after the task has been inserted. */
export function createDod(db: Database, store: Pick<TasksStore, "createComment">, taskId: string, values: string[], frozen: boolean, actor: string): void {
  const items = normalizeDodItems(values);
  db.prepare("INSERT INTO task_dod(task_id,frozen) VALUES (?,?)").run(taskId, frozen ? 1 : 0);
  const insert = db.prepare("INSERT INTO task_dod_items(id,task_id,position,text) VALUES (?,?,?,?)");
  items.forEach((text, position) => insert.run(randomUUID(), taskId, position, text));
  store.createComment({ taskId, kind: "system", authorName: actor, body: `Definition of done created by ${actor}: ${JSON.stringify(items)}` });
}

/** Caller must provide verified actor and run in a transaction with authorization consumed there. */
export function changeDod(db: Database, store: TasksStore, taskId: string, change: DodChange, actor: string): DodView {
  const task = store.getTask(taskId);
  if (!task) throw new Error("Task not found");
  const project = store.getProject(task.projectId);
  if (!project) throw new Error("Project not found");
  if (task.archivedAt || isClosedStatus(project, task.status)) throw new Error("Cannot edit Definition of done on an archived or closed card");
  const before = readDod(db, taskId);
  if (!before) throw new Error("This card has no Definition of done field");
  if (before.frozen) throw new Error("Definition of done is frozen");
  const items = before.items.map(item => ({ ...item }));
  if (change.operation === "add") {
    if (items.length >= 10) throw new Error("A card may have at most 10 Definition of done items; split the card");
    items.push({ id: randomUUID(), text: normalizeDodText(change.text), checked: false });
  } else if (change.operation === "reorder") {
    if (change.ids.length !== items.length || new Set(change.ids).size !== items.length || change.ids.some(id => !items.some(item => item.id === id))) throw new Error("Reorder needs a complete permutation of item IDs");
    items.sort((a, b) => change.ids.indexOf(a.id) - change.ids.indexOf(b.id));
  } else {
    const index = items.findIndex(item => item.id === change.id);
    if (index < 0) throw new Error("Definition of done item not found");
    if (change.operation === "remove") {
      if (items.length === 1) throw new Error("Cannot remove the final Definition of done item");
      items.splice(index, 1);
    } else items[index]!.text = normalizeDodText(change.text);
  }
  if (JSON.stringify(items) === JSON.stringify(before.items)) return before;
  const remaining = new Set(items.map(item => item.id));
  const remove = db.prepare("DELETE FROM task_dod_items WHERE task_id=? AND id=?");
  before.items.filter(item => !remaining.has(item.id)).forEach(item => remove.run(taskId, item.id));
  const write = db.prepare("INSERT INTO task_dod_items(id,task_id,position,text,checked) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET position=excluded.position, text=excluded.text, checked=excluded.checked");
  items.forEach((item, position) => write.run(item.id, taskId, position, item.text, item.checked ? 1 : 0));
  store.createComment({ taskId, kind: "system", authorName: actor, body: `Definition of done ${change.operation} by ${actor}: ${JSON.stringify(before.items)} → ${JSON.stringify(items)}` });
  return { frozen: before.frozen, items };
}
