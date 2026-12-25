import { z } from "zod";

export const SESSION_ROLES_KEY = "sessionRoles";
export const MAX_SESSION_ROLES = 32;
/** The only key with a rule of its own: one attachment per card. */
export const LEAD_ROLE = "lead";
/** The card's own Oracle: only Work Board gives this role, so no project catalog can assign it. */
export const ORACLE_ROLE = "oracle";
/** The card's own UI Oracle, given only by Work Board too. */
export const UI_ORACLE_ROLE = "ui-oracle";
export const isOracleRole = (key: string): boolean => key === ORACLE_ROLE || key === UI_ORACLE_ROLE;

/** A stable, lowercase ASCII slug; a label may change, a key never does. */
export const roleKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a role key is 1-32 lowercase letters, digits or hyphens, starting with a letter");
export const sessionRoleSchema = z.object({ key: roleKeySchema, label: z.string().trim().min(1).max(64) }).strict();
export type SessionRole = z.infer<typeof sessionRoleSchema>;

export const sessionRoleCatalogSchema = z.object({ roles: z.array(sessionRoleSchema), revision: z.number().int().min(0), explicit: z.boolean() }).strict();

/** Moves the role `key` to the boundary `slot` (0 = before the first row, length = after the last); the same array comes back when that is its own place or the boundary does not exist. */
export function reorderRoles(roles: SessionRole[], key: string, slot: number): SessionRole[] {
  const from = roles.findIndex((role) => role.key === key);
  const to = slot > from ? slot - 1 : slot;
  if (from < 0 || slot < 0 || slot > roles.length || to === from) return roles;
  const next = [...roles];
  next.splice(to, 0, next.splice(from, 1)[0]!);
  return next;
}

export const DEFAULT_SESSION_ROLES: readonly SessionRole[] = [
  { key: "lead", label: "Lead" },
  { key: "planner", label: "Planner" },
  { key: "critic", label: "Critic" },
  { key: "designer", label: "Designer" },
  { key: "executor", label: "Executor" },
  { key: "reader", label: "Reader" },
  { key: "qa", label: "QA" },
  { key: "scout", label: "Scout" },
];
