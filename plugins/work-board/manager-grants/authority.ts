import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * A manager grant binds a typed operation to its holder, project and manager revision.
 * Callers store only a digest of the opaque reference with an expiry, then consume
 * it exactly once inside the same transaction as the mutation. Recheck this authority
 * in that transaction so a manager A → B → A transition cannot revive a grant.
 * Each operation owns a bounded pool; changing its bound must not evict other pools.
 */
export const managerGrantFields = { managerRevision: z.number().int().min(0) };
export function currentManagerGrantAuthority(db: Database, projectId: string) {
  return db.prepare<[string], { manager: string | null; revision: number }>("SELECT manager, revision FROM attention_manager WHERE tracker_id=?").get(projectId);
}
export function assertManagerGrantAuthority(db: Database, projectId: string, holder: string, revision: number): void {
  const current = currentManagerGrantAuthority(db, projectId);
  if (!current || current.manager !== holder || current.revision !== revision)
    throw new Error("The manager authorization is stale; prepare a new one");
}
