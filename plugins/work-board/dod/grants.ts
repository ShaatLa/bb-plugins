import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function revokeDodOverrideGrants(db: ReturnType<BbPluginApi["storage"]["database"]>, taskId: string): void {
  db.prepare("DELETE FROM session_role_grants WHERE json_extract(request, '$.kind')='dod_override' AND json_extract(request, '$.taskId')=?").run(taskId);
}

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Revoke only check grants for the affected item, card, or holder inside the mutation transaction. */
export function revokeDodCheckGrants(db: Database, taskId: string, filter: { itemId?: string; holder?: string } = {}): void {
  db.prepare("DELETE FROM session_role_grants WHERE json_extract(request, '$.kind')='dod_check' AND json_extract(request, '$.taskId')=? AND (? IS NULL OR json_extract(request, '$.id')=?) AND (? IS NULL OR manager=?)")
    .run(taskId, filter.itemId ?? null, filter.itemId ?? null, filter.holder ?? null, filter.holder ?? null);
}
