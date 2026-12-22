import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { assertNoSecretsInValue } from "../shared/secret-guard";
import { contextPackVersionSchema, validatePack, counts, type ContextPackVersion } from "./contract";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Row = { version: number; created_at: string; author: string; payload: string };
export function contextPackHistory(db: Db, taskId: string): ContextPackVersion[] {
  return db.prepare<[string], Row>("SELECT version,created_at,author,payload FROM task_context_pack_versions WHERE task_id=? ORDER BY version").all(taskId).map(row => contextPackVersionSchema.parse({ version: row.version, createdAt: row.created_at, author: JSON.parse(row.author), pack: JSON.parse(row.payload) }));
}
export function contextPacksForProject(db: Db, projectId: string): Map<string, ContextPackVersion[]> {
  const result = new Map<string, ContextPackVersion[]>();
  const rows = db.prepare<[string], Row & { task_id: string }>("SELECT v.task_id,v.version,v.created_at,v.author,v.payload FROM task_context_pack_versions v JOIN tasks t ON t.id=v.task_id WHERE t.project_id=? ORDER BY v.task_id,v.version").all(projectId);
  for (const row of rows) {
    const versions = result.get(row.task_id) ?? [];
    versions.push(contextPackVersionSchema.parse({ version: row.version, createdAt: row.created_at, author: JSON.parse(row.author), pack: JSON.parse(row.payload) }));
    result.set(row.task_id, versions);
  }
  return result;
}
export function createContextPackStore(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const list = (taskId: string) => {
    if (!store.tasks.getTask(taskId)) throw new Error("Task not found");
    return contextPackHistory(db, taskId).map(({ pack, ...metadata }) => ({ ...metadata, counts: counts(pack) }));
  };
  const get = (taskId: string, version?: number) => {
    if (!store.tasks.getTask(taskId)) throw new Error("Task not found");
    const row = version === undefined
      ? db.prepare<[string], Row>("SELECT version,created_at,author,payload FROM task_context_pack_versions WHERE task_id=? ORDER BY version DESC LIMIT 1").get(taskId)
      : db.prepare<[string, number], Row>("SELECT version,created_at,author,payload FROM task_context_pack_versions WHERE task_id=? AND version=?").get(taskId, version);
    if (!row) {
      if (version !== undefined) throw new Error(`Context Pack version ${version} does not exist`);
      return null;
    }
    return contextPackVersionSchema.parse({ version: row.version, createdAt: row.created_at, author: JSON.parse(row.author), pack: JSON.parse(row.payload) });
  };
  const save = db.transaction((taskId: string, input: unknown, author: ContextPackVersion["author"]) => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw new Error("Task not found");
    if (task.archivedAt) throw new Error("Restore the task before changing its Context Pack");
    const pack = validatePack(input);
    assertNoSecretsInValue(author, "context pack author");
    const version = (db.prepare<[string], { version: number }>("SELECT COALESCE(MAX(version),0) AS version FROM task_context_pack_versions WHERE task_id=?").get(taskId)?.version ?? 0) + 1;
    const item = contextPackVersionSchema.parse({ version, createdAt: new Date().toISOString(), author, pack });
    db.prepare("INSERT INTO task_context_pack_versions(task_id,version,created_at,author,payload) VALUES(?,?,?,?,?)").run(taskId, version, item.createdAt, JSON.stringify(author), JSON.stringify(pack));
    return item;
  });
  return { list, get, save };
}
