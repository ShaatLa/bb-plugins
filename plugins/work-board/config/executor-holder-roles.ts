import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const EXECUTOR_HOLDER_ROLES = "executorHolderRoles";
const holderRoles = z.array(z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9-]{0,31}$/)).max(32);

export function executorHolderRoles(db: Database, projectId: string): string[] {
  const row = db.prepare<[string], { roles: string }>("SELECT roles FROM executor_holder_roles WHERE project_id=?").get(projectId);
  return row ? row.roles.split(",") : [];
}

export function setExecutorHolderRoles(db: Database, projectId: string, value: unknown): string[] {
  const input = typeof value === "string" ? value.split(",").filter(role => role.trim()) : value ?? [];
  const roles = [...new Set(holderRoles.parse(input))].sort();
  if (roles.length) {
    db.prepare<[string, string]>(
      "INSERT INTO executor_holder_roles(project_id,roles) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET roles=excluded.roles",
    ).run(projectId, roles.join(","));
  } else {
    db.prepare<[string]>("DELETE FROM executor_holder_roles WHERE project_id=?").run(projectId);
  }
  return roles;
}
