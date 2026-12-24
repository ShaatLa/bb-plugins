import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import type { tasksRpcContract } from "../shared/contract";
import { DEFAULT_TASK_STATUSES, type TaskStatusDefinition } from "../shared/statuses";

const CHANGED = "Status changed to ";
const MOVED = "Status: ";
// The one entry the archive import writes straight into the history (not through a status change) for a card whose status the
// restored archive set: it records a restore, not a move that someone made that day. Only that exact shape is skipped (author
// Work Board, this cause as the last words), so a move written by `writeStatusEntry` with any real cause still counts.
const DELETED = " (status deleted)";
const IMPORT_AUTHOR = "Work Board";
const IMPORT_CAUSE = " (archive import)";

/** The entry an archive restore writes: it records a restore, not a move. */
export const isImportEntry = (body: string, authorName: string) =>
  authorName === IMPORT_AUTHOR && body.startsWith(CHANGED) && body.endsWith(`${IMPORT_AUTHOR}${IMPORT_CAUSE}`);

const hasCause = (rest: string) => rest === "" || (rest.startsWith(" (") && rest.endsWith(")"));
function* indexesOf(text: string, needle: string, from: number) {
  for (let at = text.indexOf(needle, from); at >= 0; at = text.indexOf(needle, at + 1)) yield at;
}

/**
 * Reads one system history entry as `writeStatusEntry` writes it. `confirmed`: the entry has that format (the author is checked
 * in the usual format). `destination`: the status id of this project it names; null when the label matches no status or several
 * (an old name after a rename), so the entry counts for "any change" only.
 */
export function readStatusEntry(body: string, authorName: string, statuses: readonly TaskStatusDefinition[]): { confirmed: boolean; destination: string | null } {
  const found = new Set<string | null>();
  if (body.startsWith(CHANGED)) {
    if (isImportEntry(body, authorName)) return { confirmed: false, destination: null };
    const by = ` by ${authorName}`;
    for (const at of indexesOf(body, by, CHANGED.length + 1)) {
      if (!hasCause(body.slice(at + by.length))) continue;
      const label = body.slice(CHANGED.length, at);
      const named = statuses.filter((status) => status.name === label);
      found.add(named.length === 1 ? named[0]!.id : null);
    }
  } else if (body.startsWith(MOVED) && body.endsWith(DELETED)) {
    // A status deletion writes `Status: <old label> → <new label> (status deleted)`. Both labels may hold the arrow, so the
    // destination is found by the exact names of the project's statuses, and only one match counts.
    const middle = body.slice(MOVED.length, body.length - DELETED.length);
    if (middle.indexOf(" → ") > 0) {
      const named = statuses.filter((status) => middle.length > status.name.length + 3 && middle.endsWith(` → ${status.name}`));
      found.add(named.length === 1 ? named[0]!.id : null);
    }
  }
  const destinations = [...found];
  return { confirmed: found.size > 0, destination: destinations.length === 1 ? destinations[0]! : null };
}

/** The card ids with a confirmed status change in `[from, to)`; reads history for the Work Board app only. */
export function transitionHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, "listStatusTransitions"> {
  const db = bb.storage.database();
  return {
    listStatusTransitions({ from, to, projectId, statuses }) {
      const catalogs = new Map(store.tasks.listProjects().map((project) => [project.id, project.statuses ?? DEFAULT_TASK_STATUSES]));
      const wanted = statuses?.length ? new Set(statuses) : null;
      // From the cards to their entries through the per-card time index, bounded by the day.
      const rows = db.prepare<(string | number)[], { task_id: string; project_id: string; author_name: string; body: string }>(
        `SELECT t.id AS task_id, t.project_id, c.author_name, c.body
           FROM tasks t CROSS JOIN comments c INDEXED BY idx_comments_task_order ON c.task_id = t.id
          WHERE t.archived_at IS NULL ${projectId ? "AND t.project_id = ?" : ""}
            AND c.created_at >= ? AND c.created_at < ? AND c.kind = 'system'
            AND (substr(c.body, 1, ${CHANGED.length}) = '${CHANGED}' OR substr(c.body, 1, ${MOVED.length}) = '${MOVED}')`,
      ).all(...(projectId ? [projectId] : []), from, to);
      const matched = new Set<string>();
      for (const row of rows) {
        if (matched.has(row.task_id)) continue;
        const entry = readStatusEntry(row.body, row.author_name, catalogs.get(row.project_id) ?? DEFAULT_TASK_STATUSES);
        if (entry.confirmed && (wanted === null || (entry.destination !== null && wanted.has(entry.destination)))) matched.add(row.task_id);
      }
      return { taskIds: [...matched] };
    },
  };
}
