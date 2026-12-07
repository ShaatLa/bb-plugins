import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { cloudFamilies, localProvider } from "./model-families";
import { strength } from "./staffing-v2-wire";

const cloud = z.enum(["claude-code", "codex", "antigravity"]);
const provider = z.union([cloud, z.literal(localProvider)]);
const familyName = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,159}$/;
const family = z.string().min(1).max(1280);
export const localFamilies = (value: string) => value.split(",").map(name => name.trim());
export function localFamilyListValid(value: string) {
  const names = localFamilies(value);
  return names.every(name => familyName.test(name)) && new Set(names).size === names.length;
}
export const strengthCell = z.strictObject({ strength, providerId: provider, familyKey: family })
  .superRefine(({ providerId, familyKey }, ctx) => {
    if (providerId === localProvider) {
      if (!localFamilyListValid(familyKey)) ctx.addIssue({ code: "custom", path: ["familyKey"],
        message: "Enter unique local family names separated by commas." });
      return;
    }
    if (!(cloudFamilies[providerId] as readonly string[]).includes(familyKey)) {
      ctx.addIssue({ code: "custom", path: ["familyKey"], message: "Select a family for this provider." });
    }
  });
export const strengthCatalogInput = z.strictObject({ projectId: z.string().min(1).optional() });
export const strengthSettings = z.strictObject({
  revision: z.string(), rows: z.array(z.strictObject({ strength, providerId: provider, familyKey: family, scope: z.string() })),
});
export const strengthWrite = strengthCatalogInput.extend({
  strength, providerId: provider, familyKey: family.nullable(), expectedRevision: z.string().min(1),
});
export const strengthWriteResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("saved"), revision: z.string() }),
  z.strictObject({ status: z.literal("refused"), reasonCode: z.literal("stale_catalog_revision") }),
]);
export type StrengthCell = z.infer<typeof strengthCell>;
const entryKey = (entry: Pick<StrengthCell, "strength" | "providerId">) => `${entry.strength}:${entry.providerId}`;

export function createStrengthCatalog(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  db.exec(`CREATE TABLE IF NOT EXISTS staffing_strength_cells_v2 (
    scope TEXT NOT NULL, strength TEXT NOT NULL, provider_id TEXT NOT NULL, family_key TEXT NOT NULL,
    PRIMARY KEY (scope, strength, provider_id)
  )`);
  type ScopedCell = StrengthCell & { scope: string };
  const effective = db.prepare<[string], ScopedCell>(`SELECT scope, strength, provider_id AS providerId, family_key AS familyKey
    FROM staffing_strength_cells_v2 WHERE scope IN ('', ?) ORDER BY scope, strength, provider_id`);
  const upsert = db.prepare(`INSERT INTO staffing_strength_cells_v2 VALUES (?, ?, ?, ?)
    ON CONFLICT(scope, strength, provider_id) DO UPDATE SET family_key = excluded.family_key`);
  const remove = db.prepare("DELETE FROM staffing_strength_cells_v2 WHERE scope = ? AND strength = ? AND provider_id = ?");

  const audit = db.prepare(`INSERT INTO staffing_profile_audit_v1
    (id, created_at, scope, key, actor, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  function snapshot(scope: string) {
    const cells = new Map<string, ScopedCell>();
    for (const { scope: ownerScope, ...raw } of effective.all(scope)) {
      const row = { ...strengthCell.parse(raw), scope: ownerScope };
      cells.set(entryKey(row), row);
    }
    const rows = [...cells.values()].sort((a, b) => entryKey(a) < entryKey(b) ? -1 : 1);
    const revision = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    return { rows, revision };
  }

  return {
    snapshot,
    write: db.transaction((scope: string, key: Pick<StrengthCell, "strength" | "providerId">,
      familyKey: string | null, expectedRevision: string, actor: string) => {
      const current = snapshot(scope);
      if (current.revision !== expectedRevision) return { status: "refused" as const, reasonCode: "stale_catalog_revision" as const };
      const { strength: level, providerId } = key;
      const previous = current.rows.find(row => entryKey(row) === entryKey(key) && row.scope === scope)?.familyKey ?? null;
      if (previous === familyKey) return { status: "saved" as const, revision: current.revision };
      if (familyKey === null) remove.run(scope, level, providerId);
      else {
        const cell = strengthCell.parse({ ...key, familyKey });
        upsert.run(scope, cell.strength, cell.providerId, cell.familyKey);
      }
      audit.run(randomUUID(), Date.now(), scope, entryKey(key), actor, previous, familyKey);
      return { status: "saved" as const, revision: snapshot(scope).revision };
    }),
  };
}
