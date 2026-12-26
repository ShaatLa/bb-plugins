import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function revokeDodOverrideGrants(db: ReturnType<BbPluginApi["storage"]["database"]>, taskId: string): void {
  db.prepare("DELETE FROM session_role_grants WHERE json_extract(request, '$.kind')='dod_override' AND json_extract(request, '$.taskId')=?").run(taskId);
}

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const DOD_LIST_CHANGED = "The Definition of done changed after this authorization was prepared; read it again and prepare a new one";

/** A check grant of an edited or removed item stays, unusable, so that its refusal can name the changed list. */
export function markDodCheckGrantsStale(db: Database, taskId: string, itemId: string): void {
  db.prepare("UPDATE session_role_grants SET request=json_set(request, '$.listChanged', json('true')) WHERE json_extract(request, '$.kind')='dod_check' AND json_extract(request, '$.taskId')=? AND json_extract(request, '$.id')=?")
    .run(taskId, itemId);
}

/** Revoke only check grants for the affected item, card, or holder inside the mutation transaction. */
export function revokeDodCheckGrants(db: Database, taskId: string, filter: { itemId?: string; holder?: string } = {}): void {
  db.prepare("DELETE FROM session_role_grants WHERE json_extract(request, '$.kind')='dod_check' AND json_extract(request, '$.taskId')=? AND (? IS NULL OR json_extract(request, '$.id')=?) AND (? IS NULL OR manager=?)")
    .run(taskId, filter.itemId ?? null, filter.itemId ?? null, filter.holder ?? null, filter.holder ?? null);
}
