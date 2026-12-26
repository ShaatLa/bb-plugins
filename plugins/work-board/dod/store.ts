import { createHash, randomUUID } from "node:crypto";
import { markDodCheckGrantsStale, revokeDodCheckGrants, revokeDodOverrideGrants } from "./grants";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import type { Project, Task } from "../db/types";
import { planExemptionActive } from "../plan-exemption/record";
import { isClosedStatus } from "../shared/workflow-policy";
import { freezesDod } from "./lifecycle";
import { normalizeDodItems, normalizeDodText } from "./text";
import { dodChangeNote, dodMarkNote, parseDodNote } from "./journal";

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

/**
 * The items with a version that follows each item's text and the number of its text edits and unchecks, so a revert does not
 * restore an earlier version. Checking, reordering and changes of other items leave it.
 */
export function dodItemVersions(db: Database, taskId: string, items: readonly DodItem[]): (DodItem & { version: string })[] {
  const changes = new Map<string, number>();
  const count = (id: string) => changes.set(id, (changes.get(id) ?? 0) + 1);
  for (const { body } of db.prepare<[string], { body: string }>("SELECT body FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Definition of done %'").all(taskId)) {
    const note = parseDodNote(body);
    if (note?.kind === "edit" || (note?.kind === "mark" && !note.checked)) count(note.id);
    else if (note?.kind === "lists") for (const item of note.before) if (note.after.some(after => after.id === item.id && after.text !== item.text)) count(item.id);
  }
  return items.map(item => ({ ...item, version: createHash("sha256").update(JSON.stringify([item.id, item.text, changes.get(item.id) ?? 0])).digest("hex").slice(0, 16) }));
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

/** Reason editing an existing Definition of done is refused regardless of frozen state, or null. */
export function dodEditRefusal(task: Pick<Task, "archivedAt" | "status">, project: Project): string | null {
  if (task.archivedAt) return "Cannot edit Definition of done on an archived card";
  if (isClosedStatus(project, task.status)) return "Cannot edit Definition of done on a closed card";
  return null;
}

/** Reason creating a Definition of done on a card without one is refused, or null. */
export function dodCreationRefusal(db: Database, task: Pick<Task, "id" | "type" | "status" | "archivedAt">, project: Project): string | null {
  if (task.type === "epic") return "Epics cannot have a Definition of done";
  if (task.archivedAt) return "Cannot create Definition of done on an archived card";
  if (isClosedStatus(project, task.status)) return "Cannot create Definition of done on a closed card";
  if (freezesDod(project, task.status)) return "Cannot create Definition of done on a started card";
  const plan = db.prepare<[string], { state: string; approved_version: number | null }>("SELECT state, approved_version FROM task_plans WHERE task_id=?").get(task.id);
  if (plan && (plan.state === "approved" || plan.approved_version !== null)) return "Cannot create Definition of done on a card with an approved plan";
  if (planExemptionActive(db, task, project)) return "Cannot create Definition of done on a card with a plan exemption";
  return null;
}

/** Throw if creating or editing a Definition of done for `operation` on `task` is currently refused. */
export function assertDodChangeAllowed(db: Database, task: Pick<Task, "id" | "type" | "status" | "archivedAt">, project: Project, prior: DodView | null, operation: DodChange["operation"]): void {
  if (!prior) {
    if (operation !== "add") {
      const editRefusal = dodEditRefusal(task, project);
      if (editRefusal) throw new Error(editRefusal);
      throw new Error("This card has no Definition of done field");
    }
    const refusal = dodCreationRefusal(db, task, project);
    if (refusal) throw new Error(refusal);
    return;
  }
  const editRefusal = dodEditRefusal(task, project);
  if (editRefusal) throw new Error(editRefusal);
  if (prior.frozen) throw new Error("Definition of done is frozen");
}

/** Caller must provide verified actor and run in a transaction with authorization consumed there. */
export function changeDod(db: Database, store: TasksStore, taskId: string, change: DodChange, actor: string): DodView {
  const task = store.getTask(taskId);
  if (!task) throw new Error("Task not found");
  const project = store.getProject(task.projectId);
  if (!project) throw new Error("Project not found");
  const before = readDod(db, taskId);
  assertDodChangeAllowed(db, task, project, before, change.operation);
  if (!before) {
    createDod(db, store, taskId, [change.operation === "add" ? change.text : ""], false, actor);
    return readDod(db, taskId)!;
  }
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
      markDodCheckGrantsStale(db, taskId, change.id);
    } else {
      const text = normalizeDodText(change.text);
      if (text !== items[index]!.text) {
        const wasChecked = items[index]!.checked;
        items[index]!.text = text;
        items[index]!.checked = false;
        markDodCheckGrantsStale(db, taskId, change.id);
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
  const editRefusal = dodEditRefusal(task, project);
  if (editRefusal) throw new Error(editRefusal);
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
