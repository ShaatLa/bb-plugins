import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { assertNoSecretsInValue } from "./secret-guard";
import { profileTuple, staffingDigest, type ProfileTuple } from "./staffing";
import { tierName } from "./tiers";
import { readCatalogProjectManager } from "./work-board";

const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const threadId = z.string().regex(/^thr_[a-z0-9]+$/);
const candidate = profileTuple.extend({
  // An explicit numeric family selector, e.g. model-family- with suffix 3.2.
  familyPrefix: z.string().min(1).max(200).regex(/^\S+[-_.]$/).optional(),
});
const entry = z.object({
  label: z.string().trim().min(1).max(80),
  heavy: z.boolean(),
  primary: candidate,
  equivalents: z.array(candidate).max(8).default([]),
}).strict().refine(profile => new Set([profile.primary, ...profile.equivalents].map(tuple => tuple.providerId)).size
  === 1 + profile.equivalents.length, "List a provider only once per profile.");
export const profileListInput = z.object({ projectId: projectId.optional() }).strict();
export const profileListOutput = z.object({
  revision: z.string(),
  profiles: z.array(z.object({ key: tierName, label: z.string(), heavy: z.boolean(), status: z.enum(["available", "invalid", "unverified"]) })),
}).strict();
export const profileSettingsOutput = z.object({
  revision: z.string(),
  profiles: z.array(z.object({ key: tierName, scope: z.string(), value: entry })),
}).strict();
export const profileWriteInput = profileListInput.extend({ key: tierName, value: entry.nullable() });
const managerWrite = profileWriteInput.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) });
export const profileWriteOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), revision: z.string(), changed: z.boolean() }),
  z.object({ status: z.literal("refused"), reasonCode: z.literal("stale_catalog_revision") }),
]);
type Write = z.infer<typeof profileWriteInput>;
type Entry = z.infer<typeof entry>;
type CatalogRow = { scope: string; key: string; value: Entry };
type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Route = { projectId?: string; hostId?: string } | { environmentId: string };
type Discovery = Awaited<ReturnType<BbPluginApi["sdk"]["providers"]["models"]>>;
type Candidate = z.infer<typeof candidate>;

async function discover(bb: BbPluginApi, tuple: ProfileTuple, route: Route, signal?: AbortSignal): Promise<Discovery | undefined> {
  const timeout = AbortSignal.timeout(8_000);
  const placement = "environmentId" in route ? { environmentId: route.environmentId }
    : route.hostId ? { hostId: route.hostId, projectId: route.projectId } : { projectId: route.projectId };
  return bb.sdk.providers.models({
    ...placement, providerId: tuple.providerId, preferCached: false,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).then(result => result.modelLoadError || !result.models.length ? undefined : result, () => undefined);
}

function classify(tuple: ProfileTuple, discovery: Discovery | undefined) {
  if (!discovery) return "unverified" as const;
  const model = discovery.models.find(item => item.id === tuple.modelId);
  if (!model) return "invalid" as const;
  if (model.reasoningDiscovery !== "known") return "unverified" as const;
  return model.supportedReasoningEfforts.some(item => item.reasoningEffort === tuple.effort)
    ? "available" as const : "invalid" as const;
}

export async function validateTuple(bb: BbPluginApi, tuple: ProfileTuple, route: Route, signal?: AbortSignal) {
  return classify(tuple, await discover(bb, tuple, route, signal));
}

function numericVersion(tuple: Candidate, model: string) {
  if (!tuple.familyPrefix || !model.startsWith(tuple.familyPrefix)) return;
  const version = model.slice(tuple.familyPrefix.length);
  if (/^\d{1,8}(?:[._-]\d{1,8}){0,4}$/.test(version)) return version.split(/[._-]/).map(Number);
}

function compareVersion(a: number[], b: number[]) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

const notification = z.object({ id: z.string(), created: z.boolean() });

export function createProfiles(bb: BbPluginApi, db: Database,
  hostManager: () => string) {
  db.exec(`CREATE TABLE IF NOT EXISTS staffing_profiles_v1 (
    scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)
  );
  CREATE TABLE IF NOT EXISTS staffing_profile_audit_v1 (
    id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
    actor TEXT NOT NULL, old_value TEXT, new_value TEXT, delivered INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS staffing_profile_notices_v1 (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, message TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
  );`);
  type Stored = Omit<CatalogRow, "value"> & { value: string };
  const effective = db.prepare("SELECT scope, key, value FROM staffing_profiles_v1 WHERE scope IN ('', ?) ORDER BY scope, key");
  const save = db.prepare("INSERT INTO staffing_profiles_v1 VALUES (?, ?, ?) ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value");
  const remove = db.prepare("DELETE FROM staffing_profiles_v1 WHERE scope=? AND key=?");
  const audit = db.prepare("INSERT INTO staffing_profile_audit_v1 (id,created_at,scope,key,actor,old_value,new_value) VALUES (?,?,?,?,?,?,?)");
  const notice = db.prepare("INSERT OR IGNORE INTO staffing_profile_notices_v1 (id,scope,message) VALUES (?,?,?)");
  function snapshot(scope?: string) {
    const profiles = new Map<string, CatalogRow>();
    for (const row of effective.all(scope ?? "") as Stored[]) {
      profiles.set(row.key, { ...row, value: entry.parse(JSON.parse(row.value)) });
    }
    const ordered = [...profiles.values()].sort((a, b) => a.key.localeCompare(b.key));
    return { profiles: ordered, revision: staffingDigest(ordered) };
  }
  const commit = db.transaction(({ projectId, key, value }: Write, actor: string, expectedRevision?: string): z.infer<typeof profileWriteOutput> => {
    const scope = projectId ?? "";
    const current = snapshot(scope);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      return { status: "refused", reasonCode: "stale_catalog_revision" };
    }
    const old = current.profiles.find(row => row.key === key && row.scope === scope);
    const previous = old ? JSON.stringify(old.value) : null;
    const next = value ? JSON.stringify(value) : null;
    if (previous === next) return { status: "saved", revision: current.revision, changed: false };
    if (next !== null) {
      if (!current.profiles.some(row => row.key === key) && current.profiles.length >= 32) throw new Error("A catalog can contain at most 32 profile keys.");
      if (!scope && !old) {
        const overrides = db.prepare("SELECT DISTINCT scope FROM staffing_profiles_v1 WHERE scope <> ''").all() as { scope: string }[];
        if (overrides.some(item => {
          const profiles = snapshot(item.scope).profiles;
          return profiles.length >= 32 && !profiles.some(row => row.key === key);
        })) throw new Error("This host entry would exceed a project's 32-profile catalog limit.");
      }
      save.run(scope, key, next);
    } else remove.run(scope, key);
    audit.run(randomUUID(), Date.now(), scope, key, actor, previous, next);
    return { status: "saved", revision: snapshot(scope).revision, changed: true };
  });
  async function checkProject(scope?: string) {
    if (scope && !(await bb.sdk.projects.list()).some(project => project.id === scope)) throw new Error("Unknown catalog project.");
  }
  async function validateWrite(input: Write, signal?: AbortSignal) {
    await checkProject(input.projectId);
    if (!input.value) return;
    assertNoSecretsInValue(input.value, "profile");
    const choices = [input.value.primary, ...input.value.equivalents];
    const statuses = await Promise.all(choices.map(tuple => validateTuple(bb, tuple, { projectId: input.projectId }, signal)));
    if (statuses.some(status => status !== "available")) throw new Error("A profile tuple's model or effort is invalid or could not be verified against live discovery.");
  }
  async function authorizeManager(scope: string | undefined, actor: string, contextProject: string | undefined, signal: AbortSignal) {
    if (!scope) {
      if (hostManager() !== actor) throw new Error("Only the configured host catalog manager can write this scope.");
      return;
    }
    if (scope !== contextProject) throw new Error("Use this tool from the target BB project.");
    const manager = await readCatalogProjectManager(bb.sdk, scope, signal);
    if (manager.id !== actor) throw new Error("Only the current Work Board manager can write this project's catalog.");
  }
  bb.agents.registerTool({
    name: "spawn_gate_profile_write",
    description: "Save or remove one Spawn Gate catalog entry as the current Work Board project manager or configured host catalog manager. Supply the catalog revision from the current profiles read.",
    parameters: managerWrite,
    async execute(input, ctx) {
      const actor = threadId.safeParse(ctx.threadId);
      if (!actor.success) throw new Error("Use this tool from a verified BB session.");
      await authorizeManager(input.projectId, actor.data, ctx.projectId, ctx.signal);
      if (snapshot(input.projectId).revision !== input.expectedRevision) return JSON.stringify({ status: "refused", reasonCode: "stale_catalog_revision" });
      await validateWrite(input, ctx.signal);
      await authorizeManager(input.projectId, actor.data, ctx.projectId, ctx.signal);
      ctx.signal.throwIfAborted();
      return JSON.stringify(commit(input, actor.data, input.expectedRevision));
    },
  });
  const stop = new AbortController();
  type AuditRow = { id: string; scope: string; key: string; actor: string; old_value: string | null; new_value: string | null };
  async function deliverAudit() {
    const rows = db.prepare("SELECT id,scope,key,actor,old_value,new_value FROM staffing_profile_audit_v1 WHERE delivered=0 ORDER BY created_at LIMIT 12").all() as AuditRow[];
    for (const row of rows) {
      const result = await bb.sdk.plugins.callRpc({
        pluginId: "agent-hub", method: "notice", outputSchema: notification,
        input: {
          source: "spawn-gate", tickId: row.id, projectId: row.scope || "spawn-gate-host",
          title: row.key === "catalogManagerThreadId" ? "Spawn Gate catalog manager changed" : `Spawn Gate profile changed · ${row.key}`,
          markdown: `Scope: ${row.scope || "host"}\nActor: ${row.actor}\n\nBefore\n\n${row.old_value ?? "Absent"}\n\nAfter\n\n${row.new_value ?? "Absent"}`,
        },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
      }).catch(() => undefined);
      if (result) db.prepare("UPDATE staffing_profile_audit_v1 SET delivered=1 WHERE id=?").run(row.id);
    }
  }

  let scanCursor = 0;
  let noticeCursor = 0;
  const pendingNotices = db.prepare(`SELECT rowid, id, scope, message FROM staffing_profile_notices_v1
    WHERE delivered=0 ORDER BY rowid <= ?, rowid LIMIT 12`);
  async function scan() {
    const rows = db.prepare("SELECT scope,key,value FROM staffing_profiles_v1 ORDER BY scope,key").all() as Stored[];
    if (scanCursor >= rows.length) scanCursor = 0;
    const batch = rows.slice(scanCursor, scanCursor + 6);
    scanCursor += batch.length;
    for (const row of batch) {
      const profile = entry.parse(JSON.parse(row.value));
      await Promise.all([profile.primary, ...profile.equivalents].map(async tuple => {
        const result = await discover(bb, tuple, { projectId: row.scope || undefined }, stop.signal);
        if (!result) return;
        const listed = result.models.some(model => model.id === tuple.modelId);
        const version = numericVersion(tuple, tuple.modelId);
        const successor = version && result.models
          .flatMap(model => {
            const next = numericVersion(tuple, model.id);
            return next && compareVersion(next, version) > 0 ? [{ id: model.id, version: next }] : [];
          })
          .sort((a, b) => compareVersion(b.version, a.version) || a.id.localeCompare(b.id))[0]?.id;
        const detail = `Profile ${row.key}, ${tuple.providerId}/${tuple.modelId}`;
        if (!listed) notice.run(staffingDigest([row.scope, row.key, tuple.providerId, tuple.modelId, "missing"]), row.scope, `${detail} is no longer listed.`);
        if (successor) notice.run(staffingDigest([row.scope, row.key, tuple.providerId, tuple.modelId, successor]), row.scope, `${detail} has a newer family member: ${successor}.`);
      }));
    }
    const pending = pendingNotices.all(noticeCursor) as { rowid: number; id: string; scope: string; message: string }[];
    for (const item of pending) {
      noticeCursor = item.rowid;
      const manager = item.scope ? undefined : threadId.safeParse(hostManager()).data;
      const target = item.scope
        ? await readCatalogProjectManager(bb.sdk, item.scope, stop.signal).catch(() => undefined)
        : manager && await bb.sdk.threads.get({ threadId: manager }).catch(() => undefined);
      if (!target || target.archivedAt != null || target.deletedAt != null || (!item.scope && target.id !== manager)) continue;
      // Agent Hub deduplicates deliveries by source and tick ID, including uncertain responses.
      const sent = await bb.sdk.plugins.callRpc({
        pluginId: "agent-hub", method: "notice", outputSchema: notification,
        input: { source: "spawn-gate", tickId: item.id, projectId: target.projectId, threadId: target.id,
          title: "Spawn Gate profile model change", markdown: item.message },
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
      }).catch(() => undefined);
      if (sent) db.prepare("UPDATE staffing_profile_notices_v1 SET delivered=1 WHERE id=?").run(item.id);
    }
  }
  let draining = false;
  const timer = setInterval(async () => {
    if (draining || stop.signal.aborted) return;
    draining = true;
    try {
      await deliverAudit();
      await scan();
    } catch {
      bb.log.warn("Spawn Gate profile notices could not be checked; they will be retried.");
    } finally { draining = false; }
  }, 60_000);
  timer.unref();
  bb.onDispose(() => { stop.abort(); clearInterval(timer); });
  return {
    snapshot,
    recordHostManagerChange(previous: string, next: string) {
      if (previous === next) return;
      audit.run(randomUUID(), Date.now(), "", "catalogManagerThreadId", "settings (identity unverified)", previous || null, next || null);
    },
    managerTools(project: string, actor: string) {
      return projectId.safeParse(project).success || (actor && actor === hostManager())
        ? ["spawn_gate_profile_write"] : [];
    },
    settings: ({ projectId }: z.infer<typeof profileListInput>) => snapshot(projectId),
    async writeFromSettings(input: Write, signal?: AbortSignal) {
      await validateWrite(input, signal);
      signal?.throwIfAborted();
      return commit(input, "settings UI (identity unverified)");
    },
    async list({ projectId }: z.infer<typeof profileListInput>, signal?: AbortSignal) {
      await checkProject(projectId);
      const { profiles, revision } = snapshot(projectId);
      return {
        revision,
        profiles: await Promise.all(profiles.map(async ({ key, value }) => ({
          key, label: value.label, heavy: value.heavy,
          status: await validateTuple(bb, value.primary, { projectId }, signal),
        }))),
      };
    },
  };
}

export type Profiles = ReturnType<typeof createProfiles>;
