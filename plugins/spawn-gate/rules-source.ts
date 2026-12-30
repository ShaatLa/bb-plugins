// A project's own rules source: one process root file and its skills from one local git clone.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { roleName } from "./card";
import {
  DEFAULT_SKILLS_DIR, GRACE_MS, RESERVED_SKILLS, ROOT_CAP, SOURCE_STATES, STATUS_TTL_MS, computeStatus, evaluateSkills, newSyncState, realProbes, skillReads, skillsRootOf, sourceGet, sourceOf, syncLinks,
  type BranchCheck, type Limits, type ProjectConfig, type Probes, type SkillReads, type Source, type SourceResult, type Status,
} from "./rules-core";

const projectId = z.string().min(1).max(200);
const nullable = z.string().nullable();
/** The `source.get` result; callers in other plugins pass their own copy as `outputSchema`. */
export const sourceResult = z.object({
  projectId: z.string(), configured: z.boolean(), enabled: z.boolean(),
  clonePath: nullable, branch: nullable, head: nullable, originHead: nullable,
  state: z.enum(SOURCE_STATES), reason: nullable, fetchedAt: z.number().nullable(),
  synced: z.object({ from: z.string(), to: z.string() }).strict().nullable(),
}).strict();
export const sourceInput = z.object({ projectId, sync: z.boolean().optional() }).strict();

const rootSource = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), rootPath: z.string(), rootLength: z.number(), cap: z.number(), branch: z.string() }),
  z.object({ ok: z.literal(false), reason: z.string(), rootPath: z.string().nullable(), rootLength: z.number().nullable(), cap: z.number() }),
]);
const syncHistory = z.object({
  lastAttempt: z.object({
    at: z.number(),
    outcome: z.enum(["updated", "up_to_date", "blocked", "failed"]),
    reason: z.string().nullable(),
  }),
  lastUpdate: z.object({ at: z.number(), from: z.string(), to: z.string() }).nullable(),
});
const storedSyncHistory = syncHistory.extend({ clonePath: z.string(), branch: z.string() });
type StoredSyncHistory = z.infer<typeof storedSyncHistory>;
const sourceDetail = z.object({
  enabled: z.boolean(),
  allowSync: z.boolean(),
  clonePath: z.string().nullable(),
  branch: z.string().nullable(),
  rootFile: z.string().nullable(),
  source: rootSource,
  preview: z.string().nullable(),
  skills: z.object({
    selectable: z.array(z.string()),
    skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
    moreSkipped: z.number(),
  }).nullable(),
  sync: syncHistory.nullable(),
});
export type SourceDetail = z.infer<typeof sourceDetail>;

export const roleCatalogEntry = z.object({ key: roleName, label: z.string() }).strict();
export const roleFileDetail = z.object({
  role: roleName,
  label: z.string(),
  file: z.string(),
  ok: z.boolean(),
  length: z.number().nullable(),
  reason: z.string().nullable(),
}).strict();
export const rolesDetail = z.object({
  enabled: z.boolean(),
  gateEnabled: z.boolean(),
  catalogAvailable: z.boolean(),
  catalog: z.array(roleCatalogEntry),
  files: z.array(roleFileDetail),
}).strict();
export type RolesDetail = z.infer<typeof rolesDetail>;

export type RolePartResult =
  | { ok: true; path: string; fullText: string; length: number }
  | { ok: false; path: string; fullText: string; reason: string; length?: number };

/** Who gives a project its root rules, skills and launch source. */
export const supplierValues = z.enum(["own", "none"]);
export type Supplier = z.infer<typeof supplierValues>;

export const sourceContract = defineRpcContract({
  "source.get": {
    experimental_description: 'The launch source of a project: clone, branch, HEAD, the live origin tip and a state, e.g. {"projectId":"proj_example"}. With sync true and sourceAllowSync, a clean clone that is behind is fast-forwarded first.',
    input: sourceInput, output: sourceResult,
  },
  "source.detail": {
    experimental_description: 'Who supplies a project\'s root rules and skills, the own source\'s local state, and the project\'s configured role files, e.g. {"projectId":"proj_example"}. Reads nothing from the network.',
    input: z.object({ projectId }).strict(),
    output: z.object({ supplier: supplierValues, detail: sourceDetail.nullable(), roles: rolesDetail }).strict(),
  },
});

/** The header and the root file, as a session gets them. */
export const rootText = (status: Extract<Status, { ok: true }>) =>
  `Project process root, read from ${status.rootPath} on branch ${status.branch}. Relative links in it resolve from ${status.rootDir}.\n\n${status.text}`;

/** The plugin's own directory (the one with its package.json), whether this runs from source or from dist/. */
function pluginDir() {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) throw new Error("plugin directory not found");
  }
}

export type RulesEnv = { now?: () => number; linkedDir?: string; graceMs?: number; probes?: Probes; limits?: Partial<Limits> };
type Settings = {
  /** Every project that may have an own source. */
  projects(): string[];
  config(projectId: string): ProjectConfig;
};
const MAX_SKIPPED = 50;
const syncKey = (id: string) => "sync:project:" + id;
const sameSource = (a: ProjectConfig, b: ProjectConfig) => a.clonePath === b.clonePath && a.branch === b.branch;

function syncOutcome(r: SourceResult): StoredSyncHistory["lastAttempt"]["outcome"] {
  if (r.synced) return "updated";
  if (r.state === "fresh") return "up_to_date";
  if (r.state === "error" || r.state === "unreachable" || r.state === "missing" || r.reason?.startsWith("sync failed:")) return "failed";
  return "blocked";
}

export function createRulesSource(bb: BbPluginApi, settings: Settings, env: RulesEnv = {}) {
  const now = env.now ?? Date.now, graceMs = env.graceMs ?? GRACE_MS;
  const linkedDir = env.linkedDir ?? join(pluginDir(), "linked-skills");
  const memo = new Map<string, { at: number; key: string; status: Status }>();
  const lastReason = new Map<string, string>();
  const sourceRevisions = new Map<string, number>();
  const history = new Map<string, StoredSyncHistory>();
  const historyWrites = new Map<string, Promise<void>>();

  const enabledSources = () => settings.projects().flatMap(id => {
    const c = settings.config(id), s = c.enabled ? sourceOf(c) : null;
    return s ? [[id, s] as const] : [];
  });
  /** Names this project shares with another enabled project, mapped to that project. */
  const clashesOf = (id: string, own: Source, reads = skillReads()) => {
    const mine = new Set(reads.names(skillsRootOf(own))), clashes = new Map<string, string>();
    for (const [other, s] of enabledSources()) if (other !== id) for (const n of reads.names(skillsRootOf(s))) if (mine.has(n)) clashes.set(n, other);
    return clashes;
  };
  const syncAll = (reads: SkillReads = skillReads()) => {
    const sources = enabledSources(), count = new Map<string, number>();
    for (const [, s] of sources) for (const n of reads.names(skillsRootOf(s))) count.set(n, (count.get(n) ?? 0) + 1);
    const wanted = new Map<string, string>();
    for (const [, s] of sources) for (const n of reads.names(skillsRootOf(s))) if (!RESERVED_SKILLS.includes(n) && count.get(n) === 1 && !reads.scan(skillsRootOf(s), n).error) wanted.set(n, join(skillsRootOf(s), n));
    try { syncLinks(linkedDir, wanted); } catch (e) { bb.log.warn(`Skill link sync failed: ${e instanceof Error ? e.message : e}`); }
  };
  /** One source status per resolution, shared by the root and the skills, memoized for 2 s. */
  const statusOf = (id: string, c: ProjectConfig, identity?: BranchCheck): Status => {
    const key = JSON.stringify(c), hit = memo.get(id);
    if (hit && hit.key === key && now() - hit.at < STATUS_TTL_MS) return hit.status;
    const status = computeStatus(c, identity);
    memo.set(id, { at: now(), key, status });
    const reason = status.ok ? "" : status.reason;
    if (lastReason.get(id) !== reason) { lastReason.set(id, reason); if (reason) bb.log.warn(`Project ${id}: process root not injected: ${reason}`); }
    return status;
  };
  const effective = (c: ProjectConfig) => ({ clonePath: c.clonePath ?? null, branch: c.branch ?? null, rootFile: c.rootFile ?? null, skillsDir: c.skillsDir ?? DEFAULT_SKILLS_DIR, enabled: c.enabled ?? false, allowSync: c.allowSync ?? false });

  const diagnose = (id: string, identity?: BranchCheck) => {
    const c = settings.config(id), source = sourceOf(c), st = computeStatus(c, identity);
    const skills = source ? evaluateSkills(source, linkedDir, now(), clashesOf(id, source), graceMs) : null;
    return {
      report: {
        projectId: id, config: effective(c), enabled: c.enabled ?? false,
        source: st.ok ? { ok: true as const, rootPath: st.rootPath, rootLength: st.text.length, cap: ROOT_CAP, branch: st.branch } : { ok: false as const, reason: st.reason, rootPath: st.rootPath ?? null, rootLength: st.length ?? null, cap: ROOT_CAP },
        skills: skills && { selectable: st.ok ? skills.selectable : [], skipped: skills.skipped.slice(0, MAX_SKIPPED), moreSkipped: Math.max(0, skills.skipped.length - MAX_SKIPPED) },
        note: !c.enabled ? "Not enabled: nothing is injected and no skill is linked yet." : st.ok ? null : "The source status failed, so no skill of this project is offered either.",
      },
      status: st,
    };
  };

  const syncState = newSyncState();
  const recordSync = (id: string, clonePath: string, branch: string, result: SourceResult) => {
    const at = now();
    const previous = history.get(id);
    const record: StoredSyncHistory = {
      clonePath, branch,
      lastAttempt: { at, outcome: syncOutcome(result), reason: result.reason?.slice(0, 300) ?? null },
      lastUpdate: result.synced ? { at, ...result.synced }
        : previous && sameSource(previous, { clonePath, branch }) ? previous.lastUpdate : null,
    };
    history.set(id, record);

    // Persistence is ordered, but never extends the caller's sync deadline.
    const write = (historyWrites.get(id) ?? Promise.resolve())
      .then(() => bb.storage.kv.set(syncKey(id), record))
      .catch(error => { bb.log.warn(`Project ${id}: could not save sync history: ${String(error)}`); })
      .finally(() => { if (historyWrites.get(id) === write) historyWrites.delete(id); });
    historyWrites.set(id, write);
  };

  return {
    enabled: (id: string) => settings.config(id).enabled === true,
    /** The root text of a project with an own source, or the one line naming why it is missing. */
    instructions(id: string, identity?: BranchCheck): string | null {
      const c = settings.config(id);
      if (!c.enabled) return null;
      const st = statusOf(id, c, identity);
      return st.ok ? rootText(st) : `The project process root was not injected: ${st.reason}.`;
    },
    /** Why a new session of the project would not get its root rules, or null when it would. */
    rootProblem(id: string): string | null {
      const c = settings.config(id);
      if (!c.enabled) return "the rules source is off";
      const st = statusOf(id, c);
      return st.ok ? null : st.reason;
    },
    /** The project skills a new session is offered. */
    skills(id: string): string[] {
      const c = settings.config(id), source = c.enabled ? sourceOf(c) : null;
      if (!source) return [];
      try {
        if (!statusOf(id, c).ok) return [];
        const reads = skillReads();
        const { selectable } = evaluateSkills(source, linkedDir, now(), clashesOf(id, source, reads), graceMs, reads);
        syncAll(reads);
        return selectable;
      } catch (e) { bb.log.warn(`Project ${id}: ${e instanceof Error ? e.message : e}`); return []; }
    },
    /** Skill names that keep a project's source from being turned on. */
    clashes(id: string, config: ProjectConfig) {
      const source = sourceOf(config);
      return source ? clashesOf(id, source) : new Map<string, string>();
    },
    /** Called after settings of the source are saved. */
    changed(id: string, previous: ProjectConfig) {
      memo.delete(id);
      syncState.verified.delete(id);
      if (!sameSource(previous, settings.config(id))) sourceRevisions.set(id, (sourceRevisions.get(id) ?? 0) + 1);
      syncAll();
    },
    report: (id: string) => diagnose(id).report,
    /** The local state of the own source, and the root status behind it. */
    detail(id: string, identity?: BranchCheck): { detail: SourceDetail; status: Status } {
      const { report, status } = diagnose(id, identity);
      const { enabled, config, source, skills } = report;
      const last = history.get(id);
      return {
        status,
        detail: {
          enabled, allowSync: config.allowSync, clonePath: config.clonePath, branch: config.branch, rootFile: config.rootFile, source, preview: status.ok ? status.text : null,
          skills: skills && { ...skills, selectable: enabled ? skills.selectable : [] },
          sync: last && sameSource(last, settings.config(id)) ? { lastAttempt: last.lastAttempt, lastUpdate: last.lastUpdate } : null,
        },
      };
    },
    skillsRoot(id: string) {
      const source = sourceOf(settings.config(id));
      return source ? skillsRootOf(source) : null;
    },
    async get({ projectId: id, sync, allowRecent }: z.infer<typeof sourceInput> & { allowRecent?: boolean }): Promise<SourceResult> {
      const c = settings.config(id), revision = sourceRevisions.get(id);
      const r = await sourceGet(id, c, env.probes ?? realProbes, { sync, allowRecent, state: syncState, limits: env.limits, log: line => bb.log.info(line) });
      if (r.state !== "not_configured" && r.state !== "disabled") bb.log.info(`source.get ${id}: probed, state ${r.state}`);
      if (sync && c.enabled && c.allowSync && c.clonePath && c.branch && revision === sourceRevisions.get(id)) {
        recordSync(id, c.clonePath, c.branch, r);
      }
      return r;
    },
    /** Reads the saved sync history and links the skills, once at activation. */
    async load() {
      for (const id of settings.projects()) {
        try {
          const saved = storedSyncHistory.safeParse(await bb.storage.kv.get(syncKey(id)));
          if (saved.success && sameSource(saved.data, settings.config(id))) history.set(id, saved.data);
        } catch (error) {
          bb.log.warn(`Project ${id}: could not read sync history: ${String(error)}`);
        }
      }
      syncAll();
    },
  };
}
export type RulesSource = ReturnType<typeof createRulesSource>;

/** The `check` text. */
export const checkText = (r: ReturnType<RulesSource["report"]>) => [
  `Project ${r.projectId}: ${r.enabled ? "enabled" : "not enabled"}, allowSync ${r.config.allowSync}`,
  r.source.ok ? `Root: ${r.source.rootPath} (${r.source.rootLength} of ${r.source.cap} characters, branch ${r.source.branch})` : `Root NOT injected: ${r.source.reason}`,
  ...(r.skills ? [`Skills selectable now: ${r.skills.selectable.join(", ") || "none"}`, ...r.skills.skipped.map(s => `  skipped ${s.name}: ${s.reason}`), ...(r.skills.moreSkipped ? [`  +${r.skills.moreSkipped} more`] : [])] : ["Skills: source not configured"]),
  ...(r.note ? [r.note] : []),
].join("\n");

/** The `source` text. */
export const sourceText = (r: SourceResult) => [`Project ${r.projectId}: ${r.state}${r.reason ? ` (${r.reason})` : ""}`, `Clone: ${r.clonePath ?? "-"} on ${r.branch ?? "-"}`, `HEAD: ${r.head ?? "-"}`, `Origin tip: ${r.originHead ?? "-"}`, ...(r.synced ? [`Synced: ${r.synced.from} -> ${r.synced.to}`] : [])].join("\n");
