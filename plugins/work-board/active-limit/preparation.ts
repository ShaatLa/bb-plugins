import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { assertNoSecrets } from "../shared/secret-guard";
import { getLimit, listProcessCards, recordAudit } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export interface TypePreparation {
  projectId: string;
  typeId: string;
  name: string;
  legacyLimit: number | null;
  legacyRevision: number;
  revision: number;
  exemptions: "none";
  updatedAt: string;
}

/** Local handoff, deliberately independent of the admission and archive paths. */
export function readTypePreparation(db: Database, projectId: string): TypePreparation | null {
  return db.prepare<[string], TypePreparation>(`SELECT project_id AS projectId, type_id AS typeId, name,
    legacy_limit AS legacyLimit, legacy_revision AS legacyRevision, revision, exemptions, updated_at AS updatedAt
    FROM card_type_preparations WHERE project_id=?`).get(projectId) ?? null;
}

/**
 * Captures a sole/default type without activating it. Both the limit and the handoff have
 * independent revisions; neither an old limit read nor a concurrent edit may be overwritten.
 * Projects with legacy exemptions require a separately approved handling and cannot use this path.
 * This function is not an authorization boundary; the future caller must provide one.
 */
export function saveTypePreparation(db: Database, input: {
  projectId: string; name: string; expectedLegacyRevision: number; expectedPreparationRevision: number;
}): TypePreparation {
  const name = input.name.trim().normalize("NFC");
  if ([...name].length < 1 || [...name].length > 40) throw new Error("Type name must contain 1 to 40 characters");
  assertNoSecrets(name, "type name");
  return db.transaction(() => {
    const project = db.prepare<[string], { id: string }>("SELECT id FROM projects WHERE id=?").get(input.projectId);
    if (!project) throw new Error("Project not found");
    const limit = getLimit(db, input.projectId);
    const current = readTypePreparation(db, input.projectId);
    if (limit.revision !== input.expectedLegacyRevision) throw new Error("The active-card limit changed; read it again before preparing");
    if ((current?.revision ?? 0) !== input.expectedPreparationRevision) throw new Error("The preparation changed; read it again before saving");
    if (listProcessCards(db, input.projectId).length) throw new Error("Legacy process-card exemptions need separately approved handling before preparation");
    if (current && current.name === name && current.legacyLimit === limit.limit && current.legacyRevision === limit.revision) return current;
    const saved: TypePreparation = { projectId: input.projectId, typeId: current?.typeId ?? randomUUID(), name,
      legacyLimit: limit.limit, legacyRevision: limit.revision, revision: (current?.revision ?? 0) + 1,
      exemptions: "none", updatedAt: new Date().toISOString() };
    db.prepare<(string | number | null)[]>(`INSERT INTO card_type_preparations
      (project_id,type_id,name,legacy_limit,legacy_revision,revision,exemptions,updated_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET name=excluded.name, legacy_limit=excluded.legacy_limit,
      legacy_revision=excluded.legacy_revision, revision=excluded.revision, exemptions=excluded.exemptions, updated_at=excluded.updated_at`)
      .run(saved.projectId, saved.typeId, saved.name, saved.legacyLimit, saved.legacyRevision, saved.revision, saved.exemptions, saved.updatedAt);
    recordAudit(db, { projectId: saved.projectId, path: "owner app", actor: "owner", outcome: "limit_changed", occupancy: null,
      limit: saved.legacyLimit, cause: `prepared sole default type ${saved.name}; legacy admission unchanged` });
    return saved;
  })();
}
