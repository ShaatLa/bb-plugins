import { z } from "zod";

export const SESSION_ROLES_KEY = "sessionRoles";
export const MAX_SESSION_ROLES = 32;
/** The only key with a rule of its own: one attachment per card. */
export const LEAD_ROLE = "lead";

/** A stable, lowercase ASCII slug; a label may change, a key never does. */
export const roleKeySchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a role key is 1-32 lowercase letters, digits or hyphens, starting with a letter");
export const sessionRoleSchema = z.object({ key: roleKeySchema, label: z.string().trim().min(1).max(64) }).strict();
export type SessionRole = z.infer<typeof sessionRoleSchema>;

export const sessionRoleCatalogSchema = z.object({ roles: z.array(sessionRoleSchema), revision: z.number().int().min(0), explicit: z.boolean() }).strict();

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
