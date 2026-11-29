import { DraftStore, draftStore } from "./settings-drafts.js";
import { DEFAULT_TASK_STATUSES, STALE_STATUSES, taskStatusesSchema, type TaskStatusDefinition } from "../shared/statuses.js";
import type { Project } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import { resolveRoles } from "../shared/status-roles.js";
import type { useTasksRpc } from "../shell/data.js";

export type Addition = { key: number; name: string };
let additionKeys = 0;
export const newAddition = (): Addition => ({ key: additionKeys++, name: "" });

/** A status id from its name, unique among `taken`; ids are never derived any other way. */
function statusId(name: string, taken: readonly string[]) {
  let base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!/^[a-z]/.test(base)) base = `status_${base}`;
  base = base.slice(0, 58).replace(/_$/g, "");
  let id = base;
  for (let suffix = 2; taken.includes(id); suffix++) id = `${base}_${suffix}`;
  return id;
}
/** Renames and additions replayed by status id onto the latest stored statuses, so a flag changed meanwhile is kept. */
export function withDrafts(latest: TaskStatusDefinition[], renames: Record<string, string>, additions: Addition[], policy?: Project["workflowPolicy"]) {
  const next = latest.map((status) => (renames[status.id] === undefined ? status : { ...status, name: renames[status.id]! }));
  const added: TaskStatusDefinition[] = [];
  for (const { name } of additions) {
    if (!name.trim()) continue;
    added.push({ id: statusId(name, [...next, ...added].map((status) => status.id)), name: name.trim() });
  }
  // New statuses go before the first closed one (the project's own closed statuses), else at the end.
  const closed = resolveRoles({ workflowPolicy: policy, statuses: next }).closed;
  const done = next.findIndex((status) => closed.includes(status.id));
  next.splice(done < 0 ? next.length : done, 0, ...added);
  return next;
}

type TasksRpc = ReturnType<typeof useTasksRpc>;
/**
 * Writes `change` applied to the stored statuses it was built on. The server refuses it when they changed meanwhile
 * (a planning flag, another editor), so the change is applied once more to the reread list and nothing is undone.
 */
export async function writeStatuses(rpc: TasksRpc, projectId: string, base: TaskStatusDefinition[], change: (latest: TaskStatusDefinition[]) => TaskStatusDefinition[]) {
  const send = (from: TaskStatusDefinition[]) => rpc.call("updateProject", { projectId, baseStatuses: from, statuses: taskStatusesSchema.parse(change(from)) });
  try {
    return await send(base);
  } catch (error) {
    if (!errorMessage(error).includes(STALE_STATUSES)) throw error;
    const { projects } = await rpc.call("listProjects", {});
    return send(projects.find((entry) => entry.id === projectId)?.statuses ?? DEFAULT_TASK_STATUSES);
  }
}

type Drafts = { renames: Record<string, string>; additions: Addition[] };
export type StatusDeps = {
  projectId: string; rpc: TasksRpc; policy?: Project["workflowPolicy"];
  /** The stored statuses as the last write left them; the next write is built on them. */
  base: TaskStatusDefinition[]; onSaved: (statuses: TaskStatusDefinition[]) => void;
  /** The project's statuses as the last render showed them; only a change in them is news from the server. */
  seen?: string;
};
// A name differs from what the server holds or will hold: the one the last write sent, else the stored one.
const differing = (drafts: Drafts, deps: StatusDeps, known: Drafts) =>
  deps.base.filter((status) => drafts.renames[status.id] !== undefined && drafts.renames[status.id] !== (known.renames[status.id] ?? status.name));

/** Writes `change` on the last stored statuses and records the result as the new base. */
export async function applyStatuses(deps: StatusDeps, change: (latest: TaskStatusDefinition[]) => TaskStatusDefinition[]) {
  if (JSON.stringify(change(deps.base)) === JSON.stringify(deps.base)) return;
  const result = await writeStatuses(deps.rpc, deps.projectId, deps.base, change);
  deps.base = result.project.statuses ?? DEFAULT_TASK_STATUSES;
  deps.onSaved(deps.base);
}

// A rename saves when its field is left; a new status waits for an explicit add. A blank name is never sent.
const create = () => new DraftStore<Drafts, StatusDeps>({
  empty: { renames: {}, additions: [] },
  unsaved: (drafts, deps, known) => drafts.additions.some((row) => row.name.trim()) || (deps.base ? differing(drafts, deps, known).length > 0 : false),
  merge: (known, written) => ({ ...known, renames: { ...known.renames, ...written.renames } }),
  // The base is the result of the last write, so a sent name is dropped once the base holds it.
  reconcile: (known, deps) => ({ ...known, renames: Object.fromEntries(Object.entries(known.renames).filter(([id, name]) => deps.base?.find((status) => status.id === id)?.name !== name)) }),
  plan: (drafts, deps, known) => {
    const renames = Object.fromEntries(differing(drafts, deps, known).filter((status) => drafts.renames[status.id]!.trim()).map((status) => [status.id, drafts.renames[status.id]!]));
    return Object.keys(renames).length ? { renames, additions: [] } : null;
  },
  send: (written, deps) => applyStatuses(deps, (latest) => withDrafts(latest, written.renames, [], deps.policy)),
  settle: (current, written) => ({ ...current, renames: Object.fromEntries(Object.entries(current.renames).filter(([id, name]) => written.renames[id] !== name)) }),
});
export type StatusStore = ReturnType<typeof create>;
export const statusStore = (projectId: string) => draftStore("statuses", projectId, create);

/** Adds the named unadded rows (all of them, or those of `keys`) in one write; a row edited meanwhile stays. */
export function addRows(store: StatusStore, keys?: number[]): Promise<boolean> {
  return store.exclusive("add", async () => {
    const rows = store.state.drafts.additions.filter((row) => row.name.trim() && (!keys || keys.includes(row.key)));
    if (!rows.length) return false;
    await applyStatuses(store.deps, (latest) => withDrafts(latest, {}, rows, store.deps.policy));
    store.edit((drafts) => ({ ...drafts, additions: drafts.additions.filter((row) => !rows.some((sent) => sent.key === row.key && sent.name === row.name)) }));
  }, () => void addRows(store, keys));
}

/** Any other status write (icon, color, order, removal), after the writes before it. */
export function writeThrough(store: StatusStore, change: (latest: TaskStatusDefinition[]) => TaskStatusDefinition[]): Promise<boolean> {
  return store.exclusive("write", () => applyStatuses(store.deps, change), () => void writeThrough(store, change));
}
