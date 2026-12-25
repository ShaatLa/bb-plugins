import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { assertNoSecretsInValue } from "../shared/secret-guard";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export { DEFAULT_SESSION_ROLES, LEAD_ROLE, MAX_SESSION_ROLES, ORACLE_ROLE, SESSION_ROLES_KEY, isOracleRole, roleKeySchema, sessionRoleSchema, type SessionRole } from "../shared/session-roles";
import { DEFAULT_SESSION_ROLES, MAX_SESSION_ROLES, SESSION_ROLES_KEY, isOracleRole, sessionRoleSchema, type SessionRole } from "../shared/session-roles";

export type SessionRoleCatalog = { roles: SessionRole[]; revision: number; explicit: boolean };

/** A missing row is the seeded default (revision 0); an explicit row, even an empty one, is the catalog. */
export function sessionRoleCatalog(db: Database, projectId: string): SessionRoleCatalog {
  const row = db.prepare<[string], { roles: string; revision: number }>("SELECT roles, revision FROM session_roles WHERE project_id = ?").get(projectId);
  if (!row) return { roles: DEFAULT_SESSION_ROLES.map((role) => ({ ...role })), revision: 0, explicit: false };
  return { roles: z.array(sessionRoleSchema).parse(JSON.parse(row.roles)), revision: row.revision, explicit: true };
}

/** Whether a session may be given this role; never the system's own Oracle roles, even from a catalog that lists one. */
export const isActiveRole = (catalog: SessionRoleCatalog, key: string) => !isOracleRole(key) && catalog.roles.some((role) => role.key === key);

/** The catalog an owner or manager wants: validated, unique, secret-free; the order is kept. */
export function normalizeCatalog(value: unknown): SessionRole[] {
  const parsed = z.array(sessionRoleSchema).max(MAX_SESSION_ROLES, `at most ${MAX_SESSION_ROLES} roles`).safeParse(value);
  if (!parsed.success) throw new Error(`Invalid sessionRoles: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ")}. Expected [{"key":"executor","label":"Executor"}].`);
  const seen = new Set<string>();
  for (const role of parsed.data) {
    if (seen.has(role.key)) throw new Error(`Invalid sessionRoles: duplicate key ${role.key}`);
    seen.add(role.key);
  }
  assertNoSecretsInValue(parsed.data, "session roles");
  return parsed.data;
}

const sameCatalog = (a: readonly SessionRole[], b: readonly SessionRole[]) => JSON.stringify(a) === JSON.stringify(b);

/** Replace the catalog when `expectedRevision` is still the stored one; attachments are never rewritten. Run inside a transaction. */
export function writeCatalog(db: Database, projectId: string, roles: SessionRole[], expectedRevision: number): SessionRoleCatalog {
  const current = sessionRoleCatalog(db, projectId);
  if (current.revision !== expectedRevision)
    throw new Error(`The session roles changed since they were read (revision ${expectedRevision}, now ${current.revision}); read them again with config get ${SESSION_ROLES_KEY} and retry`);
  if (current.explicit && sameCatalog(current.roles, roles)) return current;
  db.prepare<[string, string, number, string]>(
    "INSERT INTO session_roles(project_id, roles, revision, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET roles=excluded.roles, revision=excluded.revision, updated_at=excluded.updated_at",
  ).run(projectId, JSON.stringify(roles), current.revision + 1, new Date().toISOString());
  return sessionRoleCatalog(db, projectId);
}

/** The catalog an archive carries: only one that differs from the seeded default is worth a format change. */
export function customCatalog(db: Database, projectId: string): SessionRole[] | null {
  const catalog = sessionRoleCatalog(db, projectId);
  return catalog.explicit && !sameCatalog(catalog.roles, DEFAULT_SESSION_ROLES) ? catalog.roles : null;
}
