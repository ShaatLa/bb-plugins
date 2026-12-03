import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { managerOf } from "../queue/store";
import { isActiveRole, normalizeCatalog, roleKeySchema, sessionRoleCatalog, sessionRoleSchema } from "./catalog";
import { GRANT_TTL_MS, issueGrant, type GrantRequest } from "./grants";

export const SESSION_ROLE_AUTHORIZE_TOOL = "work_board_authorize_session_role_change";

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const threadId = z.string().startsWith("thr_").describe("The attached session's thread id");

const parameters = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("catalog"), project: z.string().min(1).describe("Tracker project prefix or id"), roles: z.array(sessionRoleSchema).describe("The complete new list of session roles, in order"), expectedRevision: z.number().int().min(0).describe("sessionRolesRevision from config get, the revision the new list was built on") }).strict(),
  z.object({ kind: z.literal("attach"), key: z.string().min(1).describe("Card key, e.g. ABC-12"), threadId, role: roleKeySchema }).strict(),
  z.object({ kind: z.literal("correct"), key: z.string().min(1).describe("Card key, e.g. ABC-12"), threadId, role: roleKeySchema.nullable().describe("The role to set, or null to clear it") }).strict(),
]);

/**
 * The project manager's way to authorize one session-role change: a one-use reference, valid for five minutes, for exactly the change in the call.
 * The calling thread is the host's per-call `ctx.threadId` (the Slots pattern): no argument names it, and no CLI or RPC does this, because those carry
 * a thread id the caller chooses. The write rechecks the manager, the card and the catalog and consumes the reference with its mutation.
 */
export function registerSessionRoleAuthorizeTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: SESSION_ROLE_AUTHORIZE_TOOL,
    description: "Manager only: prepare a one-use authorization (valid 5 minutes) for one Work Board session-role change in a project you manage: replace the project's role list (kind catalog), attach a session with a role (kind attach), or correct or clear an attached session's role (kind correct). Pass the returned reference as --authorization to the matching bb work-board command.",
    parameters,
    async execute(params, ctx) {
      const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(caller)) return refuse("no calling thread context; nothing was authorized");
      let projectId: string;
      let request: GrantRequest;
      let command: string;
      if (params.kind === "catalog") {
        const project = store.tasks.listProjects().find((entry) => entry.id === params.project || entry.prefix.toLowerCase() === params.project.toLowerCase());
        if (!project) return refuse(`project ${params.project} not found`);
        projectId = project.id;
        let roles;
        try { roles = normalizeCatalog(params.roles); } catch (error) { return refuse(error instanceof Error ? error.message : String(error)); }
        const revision = sessionRoleCatalog(db, projectId).revision;
        if (revision !== params.expectedRevision) return refuse(`the session roles are at revision ${revision}, not ${params.expectedRevision}; read them again with config get sessionRoles and build the change on that`);
        request = { kind: "catalog", projectId, roles, expectedRevision: params.expectedRevision };
        command = `bb work-board config set sessionRoles '<the same JSON>' --project ${project.prefix} --expected-revision ${params.expectedRevision}`;
      } else {
        const task = store.tasks.getTaskByKey(params.key) ?? store.tasks.getTask(params.key);
        if (!task) return refuse(`task ${params.key} not found`);
        projectId = task.projectId;
        const link = store.tasks.getTaskThreadByThreadId(task.id, params.threadId);
        if (params.kind === "attach") {
          if (!isActiveRole(sessionRoleCatalog(db, projectId), params.role)) return refuse(`role ${params.role} is not one of the project's session roles`);
          request = { kind: "attach", taskId: task.id, threadId: params.threadId, role: params.role };
          command = `bb work-board attach ${task.key} --thread ${params.threadId} --role ${params.role}`;
        } else {
          if (!link) return refuse(`${params.threadId} is not attached to ${task.key}`);
          if (params.role !== null && !isActiveRole(sessionRoleCatalog(db, projectId), params.role)) return refuse(`role ${params.role} is not one of the project's session roles`);
          request = { kind: "correct", taskId: task.id, threadId: params.threadId, role: params.role, expectedRole: link.role };
          command = `bb work-board threads set-role ${task.key} --thread ${params.threadId} ${params.role === null ? "--clear" : `--role ${params.role}`}`;
        }
      }
      const manager = managerOf(db, projectId);
      if (!manager) return refuse("this project has no manager session configured, so a manager change cannot be authorized; the owner changes session roles in the Work Board settings and on the card");
      if (manager !== caller) return refuse("this thread is not the manager of the project; nothing was authorized");
      const grant = issueGrant(db, caller, projectId, request);
      return `Authorization ${grant.reference} (one use, valid ${GRANT_TTL_MS / 60000} minutes, until ${grant.expiresAt}). Run: ${command} --authorization ${grant.reference}`;
    },
  });
}
