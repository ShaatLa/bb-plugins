import { randomUUID } from "node:crypto";
import { revokeDodCheckGrants, revokeDodOverrideGrants } from "./grants";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { isClosedStatus } from "../shared/workflow-policy";
import { normalizeDodItems, normalizeDodText } from "./text";
import { dodChangeNote, dodMarkNote } from "./journal";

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

/** The card's journal notes in the order they were written, which their timestamps need not follow. */
export function dodJournalIds(db: Database, taskId: string): string[] {
  return db.prepare<[string], { id: string }>("SELECT id FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Definition of done %' ORDER BY CASE WHEN dod_order IS NULL THEN 0 ELSE 1 END,dod_order,rowid").all(taskId).map(row => row.id);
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
    } else {
      const text = normalizeDodText(change.text);
      if (text !== items[index]!.text) {
        const wasChecked = items[index]!.checked;
        items[index]!.text = text;
        items[index]!.checked = false;
        revokeDodCheckGrants(db, taskId, { itemId: change.id });
        if (wasChecked) store.createComment({ taskId, kind: "system", authorName: actor, body: `Definition of done evidence invalidated by ${actor}: item ${change.id} text changed` });
      }
    }
  }
  if (JSON.stringify(items) === JSON.stringify(before.items)) return before;
  revokeDodOverrideGrants(db, taskId);
  const remaining = new Set(items.map(item => item.id));
  const remove = db.prepare("DELETE FROM task_dod_items WHERE task_id=? AND id=?");
  before.items.filter(item => !remaining.has(item.id)).forEach(item => remove.run(taskId, item.id));
  const write = db.prepare("INSERT INTO task_dod_items(id,task_id,position,text,checked) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET position=excluded.position, text=excluded.text, checked=excluded.checked");
  items.forEach((item, position) => write.run(item.id, taskId, position, item.text, item.checked ? 1 : 0));
  store.createComment({ taskId, kind: "system", authorName: actor, body: dodChangeNote(change.operation, actor, before.items, items, "id" in change ? change.id : undefined) });
  return { frozen: before.frozen, items };
}

export function setDodChecked(db: Database, store: TasksStore, taskId: string, id: string, checked: boolean, detail: string, actor: string, pluginId?: string): DodView {
  const task = store.getTask(taskId);
  if (!task) throw new Error("Task not found");
  const project = store.getProject(task.projectId);
  if (!project) throw new Error("Project not found");
  if (task.archivedAt || isClosedStatus(project, task.status)) throw new Error("Cannot edit Definition of done on an archived or closed card");
  const view = readDod(db, taskId);
  if (!view) throw new Error("This card has no Definition of done field");
  const item = view.items.find(item => item.id === id);
  if (!item) throw new Error("Definition of done item not found");
  if (checked && !/^https:\/\//i.test(detail) && !db.prepare("SELECT 1 FROM comments WHERE task_id=? AND id=?").get(taskId, detail)) throw new Error("Evidence must be an HTTPS URL or a comment ID on this card");
  if (checked && /^https:\/\//i.test(detail)) {
    if (!/^https:\/\/[^/?#\\\s]+(?:[/?#][^\\\s]*)?$/i.test(detail) || /%(?![0-9a-f]{2})/i.test(detail)) throw new Error("Evidence must be a well-formed HTTPS URL or a comment ID on this card");
    try { const url = new URL(detail); if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new Error(); } catch { throw new Error("Evidence must be an HTTPS URL or a comment ID on this card"); }
  }
  if (item.checked === checked) return view;
  revokeDodOverrideGrants(db, taskId);
  revokeDodCheckGrants(db, taskId, { itemId: id });
  db.prepare("UPDATE task_dod_items SET checked=? WHERE task_id=? AND id=?").run(checked ? 1 : 0, taskId, id);
  store.createComment({ taskId, kind: "system", authorName: actor, body: dodMarkNote(checked, `${actor}${pluginId ? ` via plugin ${pluginId}` : ""}`, view.items.indexOf(item) + 1, id, detail) });
  return readDod(db, taskId)!;
}
