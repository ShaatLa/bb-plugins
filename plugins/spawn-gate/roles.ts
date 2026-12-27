// Project roles as one list: Work Board holds the keys and labels, the builder config the launch models,
// and a file in the rules clone the text. One change writes every place, or none of them. Where the rules branch
// accepts only pull requests, a text edit becomes one (roles-pr.ts) and nothing else is written.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { readBuilderConfig, writeBuilderConfig, type BuilderConfig } from "./builder-config";
import { roleName } from "./card";
import { hasCommit, historyOf, onDisk, prepare, requireInside, showAt, type Repo } from "./roles-git";
import { createRolePulls, pullRequestState, type Gh, type RolePull, type Target } from "./roles-pr";
import { branchChecks, roleStatus, type BranchCheck, type ProjectConfig } from "./rules-core";
import type { RolePartResult } from "./rules-source";
import { roleCatalog } from "./session-roles";
import { readLinkedTracker, workBoardBuilderPath } from "./work-board";

const MAX_ROLES = 32;
/** Reads of open cards that run at once when a delete looks for sessions. */
const CARD_READS = 4;
const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const roleInput = { projectId, role: roleName };
const label = z.string().trim().min(1).max(64);
const text = z.string().max(100_000);
const listed = z.object({
  key: z.string(), label: z.string(),
  /** Where the text is: its own file, the builder config's roleRules, or nowhere. */
  source: z.enum(["file", "config", "none"]),
  file: z.string().nullable(), length: z.number().nullable(), problem: z.string().nullable(),
  models: z.array(z.string()),
  /** The newest pull request with an edit of the role's file, where one is still shown. */
  pr: pullRequestState.nullable(),
}).strict();
export type ListedRole = z.infer<typeof listed>;
const listOutput = z.object({
  editable: z.boolean(), reason: z.string().nullable(), catalogAvailable: z.boolean(), bundledBuilder: z.boolean(),
  cardMode: z.boolean(), branch: z.string().nullable(), pullRequests: z.boolean(), pullRequestError: z.string().nullable(),
  /** The characters a new role's text may hold; the longest key is assumed. */
  room: z.number(), roles: z.array(listed),
}).strict();
export type RoleList = z.infer<typeof listOutput>;
const done = z.object({}).strict();

// Registered apart from the discoverable contract: the writes belong to the owner's page.
export const rolesContract = defineRpcContract({
  "roles.list": { input: z.object({ projectId }).strict(), output: listOutput },
  "roles.read": {
    input: z.object({ ...roleInput, commit: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }).strict(),
    output: z.object({
      text: z.string(), hash: z.string(), room: z.number(),
      /** The text of the file's open pull request. */
      pending: z.object({ number: z.number(), text: z.string() }).strict().optional(),
    }).strict(),
  },
  "roles.history": {
    input: z.object(roleInput).strict(),
    output: z.object({
      versions: z.array(z.object({ commit: z.string(), date: z.string(), subject: z.string() }).strict()),
      /** The newest version is not the current text, so it is a choice too. */
      keepNewest: z.boolean(),
    }).strict(),
  },
  "roles.save": { input: z.object({ ...roleInput, text, expected: z.string() }).strict(), output: done },
  "roles.add": { input: z.object({ projectId, key: z.string(), label, text, modelsFrom: roleName }).strict(), output: done },
  "roles.delete": {
    input: z.object(roleInput).strict(),
    output: z.object({ blockedBy: z.array(z.object({ card: z.string(), threadId: z.string(), title: z.string() }).strict()) }).strict(),
  },
});

const catalogResponse = z.object({ roles: roleCatalog, revision: z.number().int() });
const taskPage = z.object({ tasks: z.array(z.object({ id: z.string(), key: z.string() })), nextCursor: z.string().nullable() });
const taskThreads = z.object({ taskThreads: z.array(z.object({
  threadId: z.string(), title: z.string(), role: z.string().nullable(), historicalLead: z.boolean(),
})) });

type Rules = { rolesEnabled: boolean; method: string; script: string; templateFile: string; roleFiles: Record<string, string>; roleWrites: boolean; rolePushAccount: string };
type Deps = {
  policy: (projectId: string) => Rules;
  source: (projectId: string) => ProjectConfig;
  requireProject: (projectId: string) => Promise<void>;
  setRoleFiles: (projectId: string, update: (current: Record<string, string>) => Record<string, string>) => Promise<unknown>;
  rolePart: (projectId: string, role: string, options: { ignoreEnabled: true; identity: BranchCheck }) => RolePartResult | null;
  /** The characters a role file may hold in this project's session instructions. */
  room: (projectId: string, role: string, file: string, identity?: BranchCheck) => number;
  /** Fast-forwards the rules folder, as a launch does. */
  sync: (projectId: string) => Promise<unknown>;
  gh: Gh;
};
/** What a save does here: refused for `reason`, a pull request when `target` is set, else a direct push. */
type Mode = { reason: string | null; target: Target | null };

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const defaultFile = (role: string) => `roles/${role}.md`;
/** Also true through a link, and in another case where the disk ignores it. */
const sameFile = (a: string, b: string) => {
  if (a === b) return true;
  try {
    const x = statSync(a), y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
};

export function createRoles(bb: BbPluginApi, deps: Deps) {
  const pulls = createRolePulls(deps.gh, line => bb.log.warn(line));
  const bundled = (rules: Rules) => rules.method === "script" && posix.normalize(rules.script) === workBoardBuilderPath;

  /** Why this project's roles cannot be changed here, or null. */
  const blocker = (id: string): string | null => {
    const rules = deps.policy(id), source = deps.source(id);
    if (rules.method !== "card" && !bundled(rules)) return "only Card mode and the bundled Work Board builder in Script mode can edit roles here.";
    if (!rules.rolesEnabled) return "role files are off for this project. Turn on Role files in Project settings.";
    if (!source.clonePath || !source.branch) return "the rules source folder and branch are not both set.";
    if (!rules.roleWrites) return "role writes are off for this project. Turn on Role writes in Project settings.";
    return null;
  };
  const repoOf = (id: string): Repo | null => {
    const { clonePath, branch } = deps.source(id);
    return clonePath && branch ? { clone: clonePath, branch } : null;
  };
  async function modeOf(id: string): Promise<Mode> {
    const refused = blocker(id);
    if (refused) return { reason: refused, target: null };
    const { branch, enabled, allowSync } = deps.source(id);
    let target: Target | null;
    try { target = await pulls.detect(repoOf(id)!, deps.policy(id).rolePushAccount); }
    catch (error) { return { reason: `the rules of the branch ${branch} cannot be read: ${message(error)}`, target: null }; }
    const off = [!enabled && "Own rules source", !allowSync && "Update from the server"].filter(Boolean);
    if (!target || !off.length) return { reason: null, target };
    return { target, reason: `${branch} accepts only pull requests, and ${off.join(" and ")} ${off.length === 1 ? "is" : "are"} off, so the folder would never get the merged text. Turn on Own rules source and Update from the server in Project settings.` };
  }
  /** Roles are added and deleted only where every place can be written at once. */
  function requireStructure(id: string, { target }: Mode) {
    if (target) throw new Error(`Read-only: ${target.repo.branch} accepts only pull requests, so roles cannot be added or deleted here.`);
    if (!bundled(deps.policy(id))) throw new Error("Read-only: roles are added and deleted only with the bundled Work Board builder in Script mode.");
  }
  const builderOf = (id: string) => bundled(deps.policy(id)) ? readBuilderConfig(id) : null;
  /** What else the project uses `file` for; such a file is never edited or removed as a role's text. */
  const otherUse = (id: string, file: string) => {
    const repo = repoOf(id);
    if (!repo) return null;
    const uses = { "root rules file": deps.source(id).rootFile, "brief template": deps.policy(id).templateFile };
    return Object.entries(uses).find(([, other]) => other && sameFile(resolve(repo.clone, file), resolve(repo.clone, other)))?.[0] ?? null;
  };

  const callBoard = <T>(method: string, input: Record<string, unknown>, outputSchema: z.ZodType<T>, signal: AbortSignal) =>
    bb.sdk.plugins.callRpc({ pluginId: "work-board", method, input: input as never, outputSchema, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
      .then(value => outputSchema.parse(value));

  async function readCatalog(id: string, signal: AbortSignal) {
    try {
      const tracker = await readLinkedTracker(bb.sdk, id, signal);
      return { tracker, ...await callBoard("getSessionRoles", { projectId: tracker }, catalogResponse, signal) };
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }
  const writeCatalog = (tracker: string, roles: { key: string; label: string }[], expectedRevision: number, signal: AbortSignal) =>
    callBoard("updateSessionRoles", { projectId: tracker, roles, expectedRevision }, catalogResponse, signal);

  /** Every role any of the places knows, in the catalog's order. */
  function keysOf(id: string, catalog: { key: string }[], config: BuilderConfig | undefined) {
    return [...new Set([
      ...catalog.map(entry => entry.key),
      ...Object.keys(config?.roles ?? {}),
      ...Object.keys(config?.roleRules ?? {}),
      ...Object.keys(deps.policy(id).roleFiles),
    ])];
  }

  /** The builder's own text for a role: a string, or the file it names. */
  function configText(config: BuilderConfig | undefined, role: string): string | null {
    const rules = config?.roleRules;
    if (!rules || !Object.hasOwn(rules, role)) return null;
    const entry = rules[role];
    if (typeof entry === "string") return entry;
    const file = (entry as { file?: unknown } | null)?.file;
    if (typeof file !== "string") return null;
    try { return readFileSync(file, "utf8"); } catch { throw new Error(`The role text file ${file} cannot be read.`); }
  }

  /** The text a role has now, or had at `commit`: its file, else the builder config's, else none. */
  async function textOf(id: string, role: string, mode: Mode, commit?: string): Promise<string> {
    const file = deps.policy(id).roleFiles[role];
    if (!file) return configText(builderOf(id)?.config, role) ?? "";
    // Read-only shows what sessions get: the local file, tracked or not.
    if (!commit && mode.reason) {
      const local = roleStatus(deps.source(id), file, Number.MAX_SAFE_INTEGER);
      if (!local.ok) throw new Error(local.reason);
      return local.text;
    }
    const repo = repoOf(id);
    if (!repo) throw new Error("The rules source folder and branch are not both set.");
    let content: string | null;
    if (!commit && mode.target) {
      // The folder may lag behind: the branch itself has the current text.
      const remote = pulls.open(mode.target);
      content = await remote.read(await remote.tip(), file);
    } else content = await showAt(repo, commit ?? "HEAD", file);
    if (content !== null) return content;
    if (!commit && !onDisk(repo, file)) return "";
    throw new Error(commit ? `${file} has no version at ${commit.slice(0, 7)}.` : `${resolve(repo.clone, file)} is not tracked by Git.`);
  }

  async function requireRole(id: string, role: string, signal: AbortSignal) {
    const catalog = await readCatalog(id, signal);
    if (!keysOf(id, catalog?.roles ?? [], builderOf(id)?.config).includes(role)) throw new Error(`This project has no role ${JSON.stringify(role)}.`);
  }

  function requireText(id: string, role: string, file: string, value: string) {
    if (!value.trim()) throw new Error("Enter the role text.");
    const room = Math.max(0, deps.room(id, role, file));
    if (value.length > room) throw new Error(`The text is ${value.length.toLocaleString("en-US")} characters, over the ${room.toLocaleString("en-US")} limit.`);
  }

  // Role writes run one at a time; they call the settings queue, so they cannot be part of it.
  let queue: Promise<unknown> = Promise.resolve();
  async function write<T>(id: string, work: (mode: Mode) => Promise<T>): Promise<T> {
    await deps.requireProject(id);
    const result = queue.then(async () => {
      const mode = await modeOf(id);
      if (mode.reason) throw new Error(`Read-only: ${mode.reason}`);
      return work(mode);
    });
    queue = result.catch(() => {});
    return result;
  }

  /** Runs the steps in order; a failed one undoes the earlier ones, newest first. */
  async function allOrNothing(steps: { name: string; run: () => Promise<unknown>; undo?: () => Promise<unknown> }[]) {
    const undos: { name: string; undo: () => Promise<unknown> }[] = [];
    try {
      for (const step of steps) {
        await step.run();
        if (step.undo) undos.unshift({ name: step.name, undo: step.undo });
      }
    } catch (error) {
      const left: string[] = [];
      for (const { name, undo } of undos) await undo().catch(failure => { left.push(`${name} (${message(failure)})`); });
      if (!left.length) throw error;
      throw new Error(`${message(error)} Left changed: ${left.join("; ")}.`);
    }
  }

  const configStep = (builder: NonNullable<ReturnType<typeof readBuilderConfig>>, change: (config: BuilderConfig) => void) => {
    const next = structuredClone(builder.config);
    change(next);
    return {
      name: `the builder config ${builder.path}`,
      run: async () => writeBuilderConfig(builder.path, `${JSON.stringify(next, null, 2)}\n`),
      undo: async () => writeBuilderConfig(builder.path, builder.text),
    };
  };
  const settingStep = (id: string, role: string, file: string | undefined) => {
    const previous = deps.policy(id).roleFiles[role];
    const set = (value: string | undefined) => () => deps.setRoleFiles(id, current => {
      const next = { ...current };
      if (value) next[role] = value; else delete next[role];
      return next;
    });
    return { name: `the roleFiles.${role} setting`, run: set(file), undo: set(previous) };
  };
  const catalogStep = (catalog: NonNullable<Awaited<ReturnType<typeof readCatalog>>>, roles: { key: string; label: string }[], signal: AbortSignal) => {
    let revision = catalog.revision;
    return {
      name: "the Work Board role catalog",
      run: async () => { revision = (await writeCatalog(catalog.tracker, roles, catalog.revision, signal)).revision; },
      // The undo must still run when the request that failed was aborted.
      undo: () => writeCatalog(catalog.tracker, catalog.roles, revision, AbortSignal.timeout(10_000)),
    };
  };

  /** The pull requests of the role files. A merged one that the folder lacks fast-forwards it. */
  async function pullsOf(id: string, { target, reason }: Mode) {
    const files = [...new Set(Object.values(deps.policy(id).roleFiles))];
    let found = new Map<string, RolePull>();
    if (!target || !files.length) return { found, error: null };
    try { found = await pulls.open(target).states(files); }
    catch (error) { return { found, error: message(error) }; }
    if (!reason) {
      for (const pull of found.values()) {
        if (pull.state !== "merged" || !pull.mergeCommit || await hasCommit(target.repo, pull.mergeCommit)) continue;
        // One sync brings every merged edit; a skipped one is repeated by the next read.
        await deps.sync(id).catch((error: unknown) => bb.log.warn(`Project ${id}: ${message(error)}`));
        break;
      }
    }
    return { found, error: null };
  }

  return {
    async list(id: string, signal: AbortSignal): Promise<RoleList> {
      await deps.requireProject(id);
      const rules = deps.policy(id), mode = await modeOf(id), { reason } = mode;
      const catalog = await readCatalog(id, signal);
      const pull = await pullsOf(id, mode);
      const config = builderOf(id)?.config, identity = branchChecks();
      const labels = new Map(catalog?.roles.map(entry => [entry.key, entry.label]));
      const roles = keysOf(id, catalog?.roles ?? [], config).map((key): ListedRole => {
        const file = rules.roleFiles[key] ?? null;
        const candidates: unknown = config?.roles[key];
        const models = Array.isArray(candidates) ? candidates.map(item =>
          [item?.providerId, item?.model, item?.reasoningLevel].filter(Boolean).join(" · ")) : [];
        const found = file ? pull.found.get(file) : undefined;
        const base = { key, label: labels.get(key) ?? key, file, models, pr: found ? pullRequestState.strip().parse(found) : null };
        if (file) {
          const part = deps.rolePart(id, key, { ignoreEnabled: true, identity })!;
          return { ...base, source: "file", length: part.length ?? null, problem: part.ok ? null : part.reason };
        }
        try {
          const own = configText(config, key);
          return { ...base, source: own === null ? "none" : "config", length: own?.length ?? null, problem: null };
        } catch (error) {
          return { ...base, source: "config", length: null, problem: message(error) };
        }
      });
      const longest = "x".repeat(32);
      return { editable: reason === null, reason, catalogAvailable: catalog !== null, bundledBuilder: bundled(rules),
        cardMode: rules.method === "card", branch: deps.source(id).branch ?? null, pullRequests: mode.target !== null, pullRequestError: pull.error,
        room: Math.max(0, deps.room(id, longest, defaultFile(longest), identity)), roles };
    },

    async read(id: string, role: string, commit: string | undefined, signal: AbortSignal) {
      await deps.requireProject(id);
      await requireRole(id, role, signal);
      const mode = commit ? { reason: null, target: null } : await modeOf(id);
      const value = await textOf(id, role, mode, commit);
      const mapped = deps.policy(id).roleFiles[role];
      const answer = { text: value, hash: hash(value), room: Math.max(0, deps.room(id, role, mapped ?? defaultFile(role))) };
      if (!mapped || !mode.target || mode.reason) return answer;
      const remote = pulls.open(mode.target), pull = (await remote.states([mapped])).get(mapped);
      if (!pull || pull.state === "merged" || pull.state === "closed") return answer;
      return { ...answer, pending: { number: pull.number, text: await remote.read(pull.head, mapped) ?? "" } };
    },

    async history(id: string, role: string, signal: AbortSignal) {
      await deps.requireProject(id);
      await requireRole(id, role, signal);
      const file = deps.policy(id).roleFiles[role], repo = repoOf(id);
      const versions = file && repo ? await historyOf(repo, file) : [];
      let keepNewest = false;
      if (versions.length) {
        const mode = await modeOf(id);
        // The folder may not have the branch's newest text yet, and then its newest version is an earlier one.
        if (mode.target && !mode.reason) keepNewest = await showAt(repo!, versions[0]!.commit, file!) !== await textOf(id, role, mode);
      }
      return { versions, keepNewest };
    },

    save(id: string, role: string, value: string, expected: string, signal: AbortSignal) {
      return write(id, async mode => {
        await requireRole(id, role, signal);
        const mapped = deps.policy(id).roleFiles[role], file = mapped ?? defaultFile(role);
        if (!mapped && (mode.target || !bundled(deps.policy(id)))) {
          throw new Error(`The role ${role} has no file, so this page does not edit it. Set roleFiles.${role} to a file of its own.`);
        }
        const use = otherUse(id, file);
        if (use) throw new Error(`${file} is the project's ${use}, so this page does not edit it. Set roleFiles.${role} to a file of its own.`);
        const repo = repoOf(id)!;
        const changed = "The text changed since you opened it. Open the role again and repeat your change.";
        if (mode.target) {
          requireInside(repo, file);
          const remote = pulls.open(mode.target), tip = await remote.tip(), current = await remote.read(tip, file);
          // A merge would not fast-forward a folder that already has a file of its own there.
          if (current === null && onDisk(repo, file)) throw new Error(`${resolve(repo.clone, file)} is not tracked by Git.`);
          if (hash(current ?? "") !== expected) throw new Error(changed);
          // The current text again drops the pending edit.
          if (value === (current ?? "")) await remote.drop(file);
          else {
            requireText(id, role, file, value);
            await remote.propose(tip, file, value, `roles: edit ${role}`);
          }
          return {};
        }
        requireText(id, role, file, value);
        const change = await prepare(repo, deps.policy(id).rolePushAccount);
        if (hash(await textOf(id, role, mode)) !== expected) throw new Error(changed);
        const steps: Parameters<typeof allOrNothing>[0] = [];
        // The builder's text leaves its config with this save; a commit of its own keeps it in the history.
        let earlier: string | null = null;
        if (!mapped) {
          if (onDisk(repo, file)) throw new Error(`${file} already exists and is not this role's file. Set it with config set roleFiles.${role}, or remove it.`);
          const builder = builderOf(id);
          earlier = configText(builder?.config, role);
          if (builder?.config.roleRules && Object.hasOwn(builder.config.roleRules, role)) {
            steps.push(configStep(builder, config => { delete config.roleRules![role]; }));
          }
          steps.push(settingStep(id, role, file));
        }
        steps.push({ name: file, run: () => change.apply(file, value, `roles: edit ${role}`,
          earlier === null ? undefined : { text: earlier, message: `roles: ${role} text before the first edit` }) });
        await allOrNothing(steps);
        return {};
      });
    },

    add({ projectId: id, key, label: name, text: value, modelsFrom }: z.infer<typeof rolesContract["roles.add"]["input"]>, signal: AbortSignal) {
      return write(id, async mode => {
        requireStructure(id, mode);
        if (!roleName.safeParse(key).success) throw new Error("Use a key of 1–32 lowercase letters, digits and hyphens that starts with a letter.");
        if (key === "oracle") throw new Error(`The key ${key} is reserved.`);
        const catalog = await readCatalog(id, signal);
        if (!catalog) throw new Error("Work Board's role catalog cannot be read.");
        const builder = builderOf(id);
        if (keysOf(id, catalog.roles, builder?.config).includes(key)) throw new Error(`The role ${key} already exists.`);
        if (catalog.roles.length >= MAX_ROLES) throw new Error(`Work Board's role catalog is full: it holds ${MAX_ROLES} roles.`);
        const models = builder?.config.roles[modelsFrom];
        if (!builder || !Array.isArray(models) || !models.length) throw new Error(`The role ${modelsFrom} has no launch models in the builder config.`);
        const file = defaultFile(key);
        requireText(id, key, file, value);
        const repo = repoOf(id)!;
        const change = await prepare(repo, deps.policy(id).rolePushAccount);
        if (onDisk(repo, file)) throw new Error(`${file} already exists. Remove it, or choose another key.`);
        await allOrNothing([
          catalogStep(catalog, [...catalog.roles, { key, label: name }], signal),
          configStep(builder, config => { config.roles[key] = structuredClone(models); }),
          settingStep(id, key, file),
          { name: file, run: () => change.apply(file, value, `roles: add ${key}`) },
        ]);
        return {};
      });
    },

    delete(id: string, role: string, signal: AbortSignal) {
      return write(id, async mode => {
        requireStructure(id, mode);
        const catalog = await readCatalog(id, signal);
        if (!catalog) throw new Error("Work Board's role catalog cannot be read.");
        const builder = builderOf(id);
        if (!keysOf(id, catalog.roles, builder?.config).includes(role)) throw new Error(`This project has no role ${JSON.stringify(role)}.`);
        const blockedBy = await sessionsWith(catalog.tracker, role, signal);
        if (blockedBy.length) return { blockedBy };

        const files = deps.policy(id).roleFiles, file = files[role], repo = repoOf(id)!;
        // A file another role or the project itself uses stays.
        const removable = file && !otherUse(id, file)
          && !Object.entries(files).some(([other, path]) => other !== role && sameFile(resolve(repo.clone, path), resolve(repo.clone, file)));
        const change = removable ? await prepare(repo, deps.policy(id).rolePushAccount) : null;
        const steps: Parameters<typeof allOrNothing>[0] = [];
        if (catalog.roles.some(entry => entry.key === role)) {
          steps.push(catalogStep(catalog, catalog.roles.filter(entry => entry.key !== role), signal));
        }
        if (builder && (Object.hasOwn(builder.config.roles, role) || Object.hasOwn(builder.config.roleRules ?? {}, role))) {
          steps.push(configStep(builder, config => { delete config.roles[role]; delete config.roleRules?.[role]; }));
        }
        if (file) steps.push(settingStep(id, role, undefined));
        if (change) steps.push({ name: file!, run: () => change.apply(file!, null, `roles: delete ${role}`) });
        await allOrNothing(steps);
        return { blockedBy };
      });
    },
  };

  /** The sessions on open cards that still work with `role`. Any read that fails refuses the delete. */
  async function sessionsWith(tracker: string, role: string, signal: AbortSignal) {
    const tasks: { id: string; key: string }[] = [];
    let cursor: string | null = null;
    do {
      const page: z.infer<typeof taskPage> = await callBoard("listTasks", {
        projectId: tracker, omitBodies: true, excludeStatuses: ["done", "canceled"], limit: 500, ...(cursor ? { cursor } : {}),
      }, taskPage, signal);
      tasks.push(...page.tasks);
      cursor = page.nextCursor;
    } while (cursor);
    // Only the lists run a few at a time: no session check holds up the next list.
    const lists: z.infer<typeof taskThreads>["taskThreads"][] = [];
    let next = 0, failed = false;
    await Promise.all(Array.from({ length: CARD_READS }, async () => {
      while (!failed && next < tasks.length) {
        const index = next++;
        const answer = await callBoard("listTaskThreads", { taskId: tasks[index]!.id, role, reconcile: false }, taskThreads, signal)
          .catch((error: unknown) => { failed = true; throw error; });
        lists[index] = answer.taskThreads;
      }
    }));
    const found: { card: string; threadId: string; title: string }[] = [];
    for (const [index, task] of tasks.entries()) {
      for (const row of lists[index]!) {
        if (row.role !== role || row.historicalLead) continue;
        const thread = await bb.sdk.threads.get({ threadId: row.threadId, signal }).catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === "thread_not_found") return null;
          throw new Error(`Cannot check the session ${row.threadId} on ${task.key}: ${message(error)}`);
        });
        if (!thread || thread.archivedAt != null || thread.deletedAt != null) continue;
        found.push({ card: task.key, threadId: row.threadId, title: row.title });
      }
    }
    signal.throwIfAborted();
    return found;
  }
}
