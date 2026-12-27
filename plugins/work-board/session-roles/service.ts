import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Task, TasksStore } from "../db";
import { admitRole, linkQualifies, recordRoleException } from "../active-limit/admission";
import { OVER_LIMIT_ACTOR } from "../shared/active-limit";
import type { WorkFacts } from "../active-limit/occupancy";
import { consumeGrant } from "./grants";
import { applyLeadStart } from "./lead-start";
import { revokeDodCheckGrants } from "../dod/grants";
import { LEAD_ROLE, isActiveRole, isOracleRole, normalizeCatalog, sessionRoleCatalog, writeCatalog, type SessionRoleCatalog } from "./catalog";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Who calls: another plugin (named by the host, not by the caller) or any other client, which proves nothing about who it is. */
export type RoleCaller = { kind: "plugin"; pluginId: string } | { kind: "client" };
/** The only integration that sets a role without a manager authorization, and only on a new or unassigned attachment. */
export const SPAWN_GATE_PLUGIN_ID = "spawn-gate";
const isSpawnGate = (caller: RoleCaller | undefined) => caller?.kind === "plugin" && caller.pluginId === SPAWN_GATE_PLUGIN_ID;

/** The path of a role write, as the card history names it. */
export type RolePath = "owner app" | "manager CLI" | "manager RPC" | "Spawn Gate RPC" | "self role tool" | "lead role tool" | "created-card claim" | "created-card attach" | "role restore" | "queue start" | "lead start";
/** A lead handed over inside one write: the incumbent stays on the card as a former lead. */
export type LeadTransfer = { taskId: string; taskKey: string; previousThreadId: string; successorThreadId: string };
/** `host` is what the host said about the project's cards, read before the transaction; the slot check in the write uses it. */
export type RoleWriteContext = { store: TasksStore; path: RolePath; actor: string; host?: { facts?: WorkFacts | undefined; verified?: boolean | undefined } | undefined; overLimit?: boolean; keepStatus?: boolean;
  /** The caller already ran `admitRole` for this write, before it wrote the link: asked again, the new link is work the host facts never saw. */
  admitted?: boolean };
/** What one role write did: the lead it handed over, and whether it was admitted above the limit by the owner's confirmed exception. */
export type RoleWrite = { transfer: LeadTransfer | null; exception: boolean };

export const currentLeadOf = (db: Database, taskId: string): string | undefined =>
  db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(taskId)?.thread_id;

type Row = { role: string | null; historical_lead: number };
const rowOf = (db: Database, taskId: string, threadId: string) =>
  db.prepare<[string, string], Row>("SELECT role, historical_lead FROM task_threads WHERE task_id = ? AND thread_id = ?").get(taskId, threadId);

/** An explicit role decision about this attachment settles any role saved from an archive, even a clear of a role that is already empty. */
export function invalidateRestore(db: Database, taskId: string, threadId: string): void {
  db.prepare<[string, string]>("DELETE FROM task_role_restorations WHERE task_id = ? AND thread_id = ?").run(taskId, threadId);
}

function setRole(db: Database, task: Pick<Task, "id">, threadId: string, role: string | null, historical = 0): void {
  invalidateRestore(db, task.id, threadId);
  const previous = rowOf(db, task.id, threadId);
  if (previous && (previous.role !== role || previous.historical_lead !== historical)) revokeDodCheckGrants(db, task.id, { holder: threadId });
  db.prepare<[string | null, number, string, string]>("UPDATE task_threads SET role = ?, historical_lead = ? WHERE task_id = ? AND thread_id = ?").run(role, historical, task.id, threadId);
}

/** Keep the former lead's link while revoking its active role's grants. */
export function retireLead(db: Database, taskId: string, threadId: string): void {
  setRole(db, { id: taskId }, threadId, LEAD_ROLE, 1);
}

/**
 * Write a role. A lead takes the card's one current-lead slot: the incumbent, whatever its session is doing, is marked a former lead
 * (it keeps the role) and the transfer is logged on the card, all in the caller's transaction. The partial unique index backs the invariant.
 * An owner-app write the limit would refuse is let through only with `context.overLimit`; it is then recorded on the card and in the active-card audit, under the route's own label.
 */
function writeRole(db: Database, task: Pick<Task, "id" | "key">, threadId: string, role: string | null, context: RoleWriteContext, previous?: string | null): RoleWrite {
  // Taking a role that starts work needs the card's project slot; a card that already holds one keeps it.
  const exception = context.admitted ? null : admitRole(db, { taskId: task.id, role, path: context.path, actor: context.actor, host: context.host, overLimit: context.overLimit });
  const actor = exception ? OVER_LIMIT_ACTOR : context.actor;
  const incumbent = role === LEAD_ROLE
    ? db.prepare<[string, string], { id: string; thread_id: string }>("SELECT id, thread_id FROM task_threads WHERE task_id = ? AND role = 'lead' AND historical_lead = 0 AND thread_id <> ?").get(task.id, threadId)
    : undefined;
  // The links this write can move in or out of the host's qualification of card work: the target, and the lead it replaces.
  const touched = exception ? [db.prepare<[string, string], { id: string }>("SELECT id FROM task_threads WHERE task_id = ? AND thread_id = ?").get(task.id, threadId)?.id, incumbent?.id].filter((id): id is string => id !== undefined) : [];
  const qualifiedBefore = touched.map((id) => linkQualifies(db, id));
  let transfer: LeadTransfer | null = null;
  if (role !== LEAD_ROLE) setRole(db, task, threadId, role);
  else {
    if (incumbent) {
      revokeDodCheckGrants(db, task.id, { holder: incumbent.thread_id });
      db.prepare<[string, string]>("UPDATE task_threads SET historical_lead = 1 WHERE task_id = ? AND thread_id = ?").run(task.id, incumbent.thread_id);
    }
    setRole(db, task, threadId, LEAD_ROLE);
    if (incumbent) {
      context.store.createComment({
        taskId: task.id, threadId, kind: "system", authorName: "Work Board",
        body: `Lead replaced on ${task.key}: @thread:${incumbent.thread_id} is now a former lead, @thread:${threadId} is the active lead${previous === undefined ? "" : ` (was ${previous ?? "unassigned"})`} (by ${actor}, ${context.path})`,
      });
      transfer = { taskId: task.id, taskKey: task.key, previousThreadId: incumbent.thread_id, successorThreadId: threadId };
    }
  }
  if (exception) {
    const recorded = recordRoleException(db, exception, { role: role!, threadId, qualificationUnchanged: touched.every((id, index) => linkQualifies(db, id) === qualifiedBefore[index]) });
    context.store.createComment({
      taskId: task.id, threadId, kind: "system", authorName: "Work Board",
      body: `Active-card limit exception on ${task.key}: role ${role} assigned to @thread:${threadId} above the limit (${recorded.text}) by ${actor}, ${context.path}. New starts wait while no slot is free`,
    });
  }
  // Taking the lead starts work on the card; a role brought back from an archive does not, nor does a late start of a card moved meanwhile.
  if (role === LEAD_ROLE && context.path !== "role restore" && !context.keepStatus) applyLeadStart(db, context.store, task.id);
  return { transfer, exception: exception !== null };
}

/** Apply a validated native-tool write and record it in the same transaction. */
export function writeAgentRole(db: Database, task: Pick<Task, "id" | "key">, threadId: string, previous: string | null, role: string | null, context: RoleWriteContext): LeadTransfer | null {
  const { transfer } = writeRole(db, task, threadId, role, context, previous);
  if (!transfer) context.store.createComment({
    taskId: task.id, threadId, kind: "system", authorName: "Work Board",
    body: `Session role on ${task.key}: @thread:${threadId} changed from ${previous ?? "none"} to ${role ?? "none"} (by ${context.actor}, ${context.path})`,
  });
  return transfer;
}

function attachRoleHint(db: Database, task: Pick<Task, "id" | "key">, threadId: string, alreadyAssigned: boolean): string {
  const hasLead = db.prepare<[string, string], { found: number }>(
    "SELECT 1 AS found FROM task_threads WHERE task_id=? AND role=? AND historical_lead=0",
  ).get(task.id, LEAD_ROLE);
  // Only print an actual ID in a copyable command when it is safe as a shell argument.
  const target = /^thr_[a-z0-9_]+$/i.test(threadId) ? threadId : "THREAD";
  const attach = alreadyAssigned ? [] : [
    `Attach without a role using \`bb work-board attach ${task.key} --thread ${target}\`. To attach yourself, omit --thread.`,
  ];
  return [
    ...attach,
    "If work_board_set_card_session_role is available, the current lead assigns the role with the target threadId.",
    ...(alreadyAssigned ? [] : ["Use that tool without threadId to fill your own empty role. Self-assignment to lead requires an empty lead slot."]),
    "If the tool is unavailable in your session, the owner can assign the role in the card's role picker.",
    ...(hasLead ? [] : [
      "This card has no current lead. The configured manager can also prepare a one-use manager authorization with work_board_authorize_session_role_change.",
      alreadyAssigned ? "Use the grant as --authorization with threads set-role." : "Use the grant as --authorization with attach --role.",
    ]),
  ].join("\n");
}

/**
 * The checks of an attach that asks for a role, run inside the attach transaction before the link is written, so a refusal changes nothing.
 * Returns the manager that authorized it (null for Spawn Gate) when the role must be written after the link is; `false` for a repeat of the
 * assigned role, which writes nothing, spends no authorization and never brings a former lead back.
 */
export function checkRoleOnAttach(db: Database, input: { task: Pick<Task, "id" | "key" | "projectId">; threadId: string; role: string; authorization?: string; caller?: RoleCaller }): { actor: string } | false {
  const { task, threadId, role } = input;
  if (!isActiveRole(sessionRoleCatalog(db, task.projectId), role))
    throw new Error(`Role ${role} is not one of the project's session roles; read them with config get sessionRoles. Nothing was attached.`);
  const current = rowOf(db, task.id, threadId)?.role ?? null;
  if (current === role) return false;
  if (current !== null) throw new Error(`${threadId} already holds the role ${current} on ${task.key}. Nothing was changed.\n${attachRoleHint(db, task, threadId, true)}`);
  if (isSpawnGate(input.caller)) return { actor: SPAWN_GATE_PLUGIN_ID };
  if (!input.authorization) throw new Error(`The attach did not assign a role. Nothing was attached.\n${attachRoleHint(db, task, threadId, false)}`);
  return { actor: consumeGrant(db, input.authorization, task.projectId, { kind: "attach", taskId: task.id, threadId, role }) };
}

export function applyRoleOnAttach(db: Database, task: Pick<Task, "id" | "key">, threadId: string, role: string, context: RoleWriteContext): LeadTransfer | null {
  return writeRole(db, task, threadId, role, context).transfer;
}

/**
 * Change, clear or reactivate the role of an attached session: the owner's card picker, or the manager with the grant prepared for exactly this change.
 * Setting `lead` on a former lead brings it back and demotes the incumbent; `available` says the host still has that session.
 */
export function correctRole(db: Database, input: Parameters<typeof correctRoleWrite>[1]): LeadTransfer | null {
  return correctRoleWrite(db, input).transfer;
}

/** `overLimit` is the owner app's confirmed exception and is never honored for a manager's grant. */
export function correctRoleWrite(db: Database, input: { task: Pick<Task, "id" | "key" | "projectId">; threadId: string; role: string | null; actor: { kind: "owner" } | { kind: "manager"; authorization: string }; store: TasksStore; path: RolePath; available?: boolean; host?: RoleWriteContext["host"]; overLimit?: boolean }): RoleWrite {
  const { task, threadId, role } = input;
  const current = rowOf(db, task.id, threadId);
  if (!current) throw new Error(`Thread ${threadId} is not attached to ${task.key}`);
  if (role !== null && !isActiveRole(sessionRoleCatalog(db, task.projectId), role))
    throw new Error(`Role ${role} is not one of the project's session roles; choose an active one or clear the role`);
  const actor = input.actor.kind === "manager" ? consumeGrant(db, input.actor.authorization, task.projectId, { kind: "correct", taskId: task.id, threadId, role, expectedRole: current.role }) : "owner";
  if (current.role === role && !(role === LEAD_ROLE && current.historical_lead === 1)) { if (role === null) invalidateRestore(db, task.id, threadId); return { transfer: null, exception: false }; }
  if (current.role === LEAD_ROLE && current.historical_lead === 1 && role === LEAD_ROLE && input.available !== true)
    throw new Error(`${threadId} is a former lead of ${task.key} and its session is no longer available, so it cannot take the lead role back`);
  return writeRole(db, task, threadId, role, { store: input.store, path: input.path, actor, host: input.host, overLimit: input.actor.kind === "owner" && input.overLimit === true });
}

/** Replace a project's catalog: the owner's settings, or the manager with a grant for exactly this catalog and revision. */
export function replaceCatalog(db: Database, input: { projectId: string; roles: unknown; expectedRevision: number; actor: { kind: "owner" } | { kind: "manager"; authorization: string } }): SessionRoleCatalog {
  const roles = normalizeCatalog(input.roles);
  // Only a new entry is refused: a catalog that already lists the key stays readable and editable.
  const listed = new Set(sessionRoleCatalog(db, input.projectId).roles.map((role) => role.key));
  const reserved = roles.find((role) => isOracleRole(role.key) && !listed.has(role.key));
  if (reserved) throw new Error(`Invalid sessionRoles: the key ${reserved.key} is reserved for Work Board's own Oracle`);
  if (input.actor.kind === "manager") consumeGrant(db, input.actor.authorization, input.projectId, { kind: "catalog", projectId: input.projectId, roles, expectedRevision: input.expectedRevision });
  return writeCatalog(db, input.projectId, roles, input.expectedRevision);
}
