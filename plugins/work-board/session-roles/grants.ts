import { createHash, randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DOD_LIST_CHANGED } from "../dod/grants";
import { managerOf } from "../queue/store";
import { roleKeySchema, sessionRoleSchema } from "./catalog";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const GRANT_TTL_MS = 5 * 60 * 1000;
export const MAX_OUTSTANDING_GRANTS = 64;
const threadIdSchema = z.string().startsWith("thr_");

/** The exact change a grant covers; the tool and the write normalize to this shape, so any difference is a different request. */
export const grantRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("catalog"), projectId: z.string(), roles: z.array(sessionRoleSchema), expectedRevision: z.number().int().min(0) }).strict(),
  z.object({ kind: z.literal("attach"), taskId: z.string(), threadId: threadIdSchema, role: roleKeySchema }).strict(),
  z.object({ kind: z.literal("correct"), taskId: z.string(), threadId: threadIdSchema, role: roleKeySchema.nullable(), expectedRole: roleKeySchema.nullable() }).strict(),
  z.object({ kind: z.literal("dod_change"), taskId: z.string(), payload: z.string(), prior: z.string() }).strict(),
  z.object({ kind: z.literal("dod_check"), role: z.string(), taskId: z.string(), id: z.string(), text: z.string(), prior: z.boolean(), checked: z.boolean(), detail: z.string() }).strict(),
  z.object({ kind: z.literal("dod_override"), taskId: z.string(), target: z.string(), reason: z.string(), source: z.string(), prior: z.string(), revision: z.number().int() }).strict(),
  z.object({ kind: z.literal("dod_setting"), projectId: z.string(), enabled: z.boolean() }).strict(),
  // A plan exemption on one card: the grant holder (the `manager` column) is judged again at the write as the project's manager or the card's active lead; `hadRecord` is the card's state when it was prepared.
  z.object({ kind: z.literal("plan_exemption"), taskId: z.string(), enabled: z.boolean(), reason: z.string(), hadRecord: z.boolean() }).strict(),
]);
export type GrantRequest = z.infer<typeof grantRequestSchema>;

const digestOf = (reference: string) => createHash("sha256").update(reference).digest("hex");
const canonical = (request: GrantRequest) => JSON.stringify(grantRequestSchema.parse(request));

/** Store a grant for `manager` and return its opaque reference (only its digest is kept). Expired grants and the oldest past the bound are dropped. */
export function issueGrant(db: Database, manager: string, projectId: string, request: GrantRequest, now = Date.now()): { reference: string; expiresAt: string } {
  const reference = `wbsr_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(now + GRANT_TTL_MS).toISOString();
  db.transaction(() => {
    db.prepare<[string]>("DELETE FROM session_role_grants WHERE expires_at <= ?").run(new Date(now).toISOString());
    const dodPool = request.kind === "dod_check" || request.kind === "dod_override";
    if (dodPool) {
      db.prepare<[string, string, number]>(
        "DELETE FROM session_role_grants WHERE digest IN (SELECT digest FROM session_role_grants WHERE project_id = ? AND json_extract(request, '$.kind') IN ('dod_check', 'dod_override') ORDER BY expires_at, rowid LIMIT max(0, (SELECT COUNT(*) FROM session_role_grants WHERE project_id = ? AND json_extract(request, '$.kind') IN ('dod_check', 'dod_override')) - ?))",
      ).run(projectId, projectId, MAX_OUTSTANDING_GRANTS - 1);
    } else {
      db.prepare<[number]>(
        "DELETE FROM session_role_grants WHERE digest IN (SELECT digest FROM session_role_grants WHERE json_extract(request, '$.kind') IN ('catalog', 'attach', 'correct', 'dod_change', 'dod_setting', 'plan_exemption') ORDER BY expires_at, digest LIMIT max(0, (SELECT COUNT(*) FROM session_role_grants WHERE json_extract(request, '$.kind') IN ('catalog', 'attach', 'correct', 'dod_change', 'dod_setting', 'plan_exemption')) - ?))",
      ).run(MAX_OUTSTANDING_GRANTS - 1);
    }
    db.prepare<[string, string, string, string, string]>("INSERT INTO session_role_grants(digest, manager, project_id, request, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(digestOf(reference), manager, projectId, canonical(request), expiresAt);
  })();
  return { reference, expiresAt };
}

/**
 * Check and consume a grant inside the caller's write transaction, so a refused or failed write keeps it.
 * Returns the manager it was issued to. The project's manager must still be the one it was issued to and the request must be exactly the authorized one.
 */
export function consumeGrant(db: Database, reference: string | undefined, projectId: string, request: GrantRequest, now = Date.now(), holderRefusal?: (holder: string) => string | null): string {
  const tool = request.kind.startsWith("dod_") ? "work_board_authorize_dod" : "work_board_authorize_session_role_change";
  if (!reference) throw new Error(`This change needs a manager authorization: prepare one with the ${tool} tool and pass it as --authorization`);
  const digest = digestOf(reference);
  const row = db.prepare<[string], { manager: string; project_id: string; request: string; expires_at: string }>("SELECT manager, project_id, request, expires_at FROM session_role_grants WHERE digest = ?").get(digest);
  if (!row) throw new Error("The authorization is unknown or was already used; prepare a new one");
  if (Date.parse(row.expires_at) <= now) {
    db.prepare<[string]>("DELETE FROM session_role_grants WHERE digest = ?").run(digest);
    throw new Error("The authorization expired; prepare a new one");
  }
  if (row.project_id !== projectId) throw new Error("The authorization was prepared for another project; prepare a new one");
  // A grant for a manager change needs the same manager still; another kind judges its holder itself.
  const refusal = holderRefusal ? holderRefusal(row.manager) : managerOf(db, projectId) !== row.manager ? "The authorization was issued to a session that is no longer this project's manager; prepare a new one" : null;
  if (refusal) throw new Error(refusal);
  if (row.request !== canonical(request)) {
    // A list edit grant that differs only in the list it was prepared against names that reason.
    const stored = JSON.parse(row.request) as { kind: string; prior: string };
    const listChanged = request.kind === "dod_change" && stored.kind === "dod_change" && canonical({ ...request, prior: stored.prior }) === row.request;
    throw new Error(listChanged ? DOD_LIST_CHANGED : "The authorization was prepared for a different change; prepare one for exactly this change");
  }
  db.prepare<[string]>("DELETE FROM session_role_grants WHERE digest = ?").run(digest);
  return row.manager;
}
