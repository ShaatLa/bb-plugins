import { createHash, randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { assertManagerGrantAuthority, currentManagerGrantAuthority } from "./authority";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type ManagerOperation = { kind: string; managerRevision: number };
const digest = (reference: string) => createHash("sha256").update(reference).digest("hex");
const TTL = 5 * 60_000;
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

/**
 * Issue a one-use manager grant for a normalized, typed operation. The holder and
 * current manager revision are rechecked before storage. Only the reference's
 * digest is stored with the project, holder, canonical operation and expiry.
 * `namespace` gives each feature an independent bounded pool of 64 grants.
 */
export function issueManagerGrant<T extends ManagerOperation>(db: Database, holder: string, projectId: string, namespace: string, request: T, now = Date.now()) {
  if (!namespace || !request.kind.startsWith(namespace)) throw new Error("Invalid grant namespace");
  const reference = `wbsr_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(now + TTL).toISOString();
  db.transaction(() => {
    assertManagerGrantAuthority(db, projectId, holder, request.managerRevision);
    db.prepare("DELETE FROM session_role_grants WHERE expires_at<=?").run(new Date(now).toISOString());
    db.prepare(`DELETE FROM session_role_grants WHERE digest IN (SELECT digest FROM session_role_grants WHERE substr(json_extract(request,'$.kind'),1,length(?))=? ORDER BY expires_at,digest LIMIT max(0,(SELECT COUNT(*) FROM session_role_grants WHERE substr(json_extract(request,'$.kind'),1,length(?))=?)-63))`).run(namespace, namespace, namespace, namespace);
    db.prepare("INSERT INTO session_role_grants(digest,manager,project_id,request,expires_at) VALUES (?,?,?,?,?)").run(digest(reference), holder, projectId, canonical(request), expiresAt);
  })();
  return { reference, expiresAt };
}

/** Consume only inside the caller's mutation transaction, so failures roll back use. */
export function consumeManagerGrant<T extends ManagerOperation>(db: Database, reference: string | undefined, projectId: string, request: T, toolName: string, now = Date.now()): string {
  if (!reference) throw new Error(`This change needs a manager or owner authorization: prepare one with ${toolName} and pass it as --authorization`);
  const key = digest(reference);
  const row = db.prepare<[string], { manager: string; project_id: string; request: string; expires_at: string }>("SELECT manager,project_id,request,expires_at FROM session_role_grants WHERE digest=?").get(key);
  if (!row || row.project_id !== projectId || Date.parse(row.expires_at) <= now) throw new Error("Manager authorization is unknown, expired, used or for another project; prepare a new one");
  assertManagerGrantAuthority(db, projectId, row.manager, request.managerRevision);
  if (row.request !== canonical(request)) throw new Error("Manager authorization was prepared for a different change, or the current value changed since; prepare a new one");
  db.prepare("DELETE FROM session_role_grants WHERE digest=?").run(key);
  return row.manager;
}
export { currentManagerGrantAuthority };
