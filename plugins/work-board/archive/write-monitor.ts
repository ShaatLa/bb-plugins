import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEFAULT_SESSION_ROLES, sessionRoleSchema } from "../shared/session-roles";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Monitor = { check: (id: string) => void; dirty: Set<string>; projects: Map<string, boolean>; active: boolean };
const monitors = new WeakMap<Db, Monitor>();

// Keep in step with cardRecord and the stores it delegates to; these rows enter its archive projection.
export const ARCHIVE_TASK_TABLES = new Set([
  "tasks", "task_labels", "comments", "task_threads", "task_retired_leads", "task_pr_links", "task_questions",
  "task_activity_history", "task_dependencies", "task_relations", "task_key_aliases", "task_plans", "task_plan_versions",
  "task_plan_notes", "task_plan_reviews", "task_recap_notes", "task_plan_exemptions", "task_dod", "task_dod_items",
  "task_context_pack_versions", "staffing_rounds", "staffing_events", "staffing_launches", "staffing_outcomes",
]);

/** Track archive-affecting rows and validate before the outermost SQLite transaction commits. */
export function installPackWriteMonitor(db: Db, check: (taskId: string) => void): void {
  const existing = monitors.get(db);
  if (existing) { existing.check = check; return; }
  const state: Monitor = { check, dirty: new Set(), projects: new Map(), active: false };
  monitors.set(db, state);
  db.function("work_board_pack_changed", (id: unknown) => { if (state.active && typeof id === "string") state.dirty.add(id); return 0; });
  const roleFlag = (catalog: unknown, threads: unknown, retired: unknown) => {
    const custom = typeof catalog === "string" && JSON.stringify(z.array(sessionRoleSchema).parse(JSON.parse(catalog))) !== JSON.stringify(DEFAULT_SESSION_ROLES);
    return custom || !!threads || !!retired;
  };
  db.function("work_board_pack_project_before", (id: unknown, catalog: unknown, threads: unknown, retired: unknown) => {
    if (state.active && typeof id === "string" && !state.projects.has(id)) state.projects.set(id, roleFlag(catalog, threads, retired));
    return 0;
  });
  const flagQuery = (project: string) => `SELECT work_board_pack_project_before(${project}, (SELECT roles FROM session_roles WHERE project_id=${project}), EXISTS(SELECT 1 FROM task_threads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=${project} AND th.role IS NOT NULL), EXISTS(SELECT 1 FROM task_retired_leads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=${project}))`;

  const tables = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const { name } of tables) {
    if (!ARCHIVE_TASK_TABLES.has(name) && !["attachments", "session_roles", "staffing_roles", "plan_iteration_holds"].includes(name)) continue;
    const columns = db.prepare<[], { name: string }>(`PRAGMA table_info(${ident(name)})`).all().map(row => row.name);
    const taskColumn = name === "tasks" ? "id" : columns.includes("task_id") ? "task_id" : null;
    if (!taskColumn && name !== "attachments" && name !== "session_roles" && name !== "staffing_roles") continue;
    for (const [action, refs] of [["INSERT", ["NEW"]], ["UPDATE", ["OLD", "NEW"]], ["DELETE", ["OLD"]]] as const) {
      const statements: string[] = [];
      for (const ref of refs) {
        if (taskColumn) statements.push(`SELECT work_board_pack_changed(${ref}.${ident(taskColumn)}) WHERE EXISTS (SELECT 1 FROM task_context_pack_versions WHERE task_id=${ref}.${ident(taskColumn)});`);
        if (name === "attachments") statements.push(`SELECT work_board_pack_changed(COALESCE(${ref}.task_id,(SELECT task_id FROM comments WHERE id=${ref}.comment_id))) WHERE EXISTS (SELECT 1 FROM task_context_pack_versions WHERE task_id=COALESCE(${ref}.task_id,(SELECT task_id FROM comments WHERE id=${ref}.comment_id)));`);
        if (name === "staffing_roles") statements.push(`SELECT work_board_pack_changed((SELECT task_id FROM staffing_rounds WHERE id=${ref}.round_id)) WHERE EXISTS (SELECT 1 FROM task_context_pack_versions WHERE task_id=(SELECT task_id FROM staffing_rounds WHERE id=${ref}.round_id));`);
        if (name === "plan_iteration_holds") statements.push(`SELECT work_board_pack_changed((SELECT task_id FROM task_questions WHERE id=${ref}.question_id));`);
      }
      if (["task_threads", "task_retired_leads", "session_roles"].includes(name)) {
        const projects = refs.map(ref => name === "session_roles" ? `${ref}.project_id` : `(SELECT project_id FROM tasks WHERE id=${ref}.task_id)`);
        const event = name === "task_threads" && action === "UPDATE" ? "UPDATE OF role, task_id" : action;
        db.exec(`CREATE TEMP TRIGGER ${ident(`wb_pack_before_${name}_${action}`)} BEFORE ${event} ON main.${ident(name)} BEGIN ${projects.map(project => `${flagQuery(project)};`).join(" ")} END`);
      }
      if (statements.length) db.exec(`CREATE TEMP TRIGGER ${ident(`wb_pack_${name}_${action}`)} AFTER ${action} ON main.${ident(name)} BEGIN ${statements.join(" ")} END`);
    }
  }
  // A move can change the role flag in both projects without changing any thread row.
  db.exec(`CREATE TEMP TRIGGER wb_pack_before_task_move BEFORE UPDATE OF project_id ON main.tasks
    WHEN OLD.project_id != NEW.project_id BEGIN ${flagQuery("OLD.project_id")}; ${flagQuery("NEW.project_id")}; END`);
  const originalTransaction = db.transaction.bind(db);
  const flush = () => {
    for (const [project, before] of state.projects) {
      const row = db.prepare<[string, string, string], { catalog: string | null; threads: number; retired: number }>("SELECT (SELECT roles FROM session_roles WHERE project_id=?) AS catalog, EXISTS(SELECT 1 FROM task_threads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=? AND th.role IS NOT NULL) AS threads, EXISTS(SELECT 1 FROM task_retired_leads th JOIN tasks t ON t.id=th.task_id WHERE t.project_id=?) AS retired").get(project, project, project)!;
      if (before !== roleFlag(row.catalog, row.threads, row.retired)) for (const item of db.prepare<[string], { task_id: string }>("SELECT DISTINCT v.task_id FROM task_context_pack_versions v JOIN tasks t ON t.id=v.task_id WHERE t.project_id=?").all(project)) state.dirty.add(item.task_id);
    }
    const dirty = [...state.dirty];
    state.dirty.clear(); state.projects.clear();
    for (const id of dirty) state.check(id);
  };
  const guarded = <F extends (...args: any[]) => any>(fn: F) => {
    const parents: boolean[] = [];
    const native = originalTransaction((...args: Parameters<F>) => {
      const value = fn(...args);
      if (!parents.at(-1)) flush();
      return value;
    });
    const call = (mode: "default" | "deferred" | "immediate" | "exclusive", args: Parameters<F>) => {
      const before = new Set(state.dirty), projectsBefore = new Map(state.projects);
      parents.push(db.inTransaction);
      try { return native[mode](...args); }
      catch (error) { state.dirty = before; state.projects = projectsBefore; throw error; }
      finally { parents.pop(); }
    };
    const result = ((...args: Parameters<F>) => call("default", args)) as typeof native;
    result.deferred = (...args: Parameters<F>) => call("deferred", args);
    result.immediate = (...args: Parameters<F>) => call("immediate", args);
    result.exclusive = (...args: Parameters<F>) => call("exclusive", args);
    return result;
  };
  db.transaction = guarded as typeof db.transaction;
  const originalPrepare = db.prepare.bind(db);
  const monitoredPrepare = ((sql: string) => {
    const statement = originalPrepare(sql);
    if (!statement.readonly) {
      if (statement.reader) Object.defineProperty(statement, "iterate", { configurable: true, writable: true, value: () => { throw new Error("Mutating statements cannot use iterate while archive budget checks are active"); } });
      for (const method of ["run", "get", "all"] as const) {
        const original = statement[method].bind(statement) as (...args: any[]) => any;
        Object.defineProperty(statement, method, { configurable: true, writable: true, value: (...args: any[]) => db.inTransaction || !state.active ? original(...args) : db.transaction(() => original(...args))() });
      }
    }
    return statement;
  }) as typeof db.prepare;
  Object.defineProperty(db, "prepare", { configurable: true, writable: true, value: monitoredPrepare });
  const originalExec = db.exec.bind(db);
  db.exec = ((sql: string) => db.inTransaction || !state.active || /^\s*VACUUM\b/i.test(sql)
    ? originalExec(sql) : db.transaction(() => originalExec(sql))()) as typeof db.exec;
  state.active = true;
}
