import { cardAdmissionRequired, isCardAdmissionRefusal, isCardParentRefusal, StartRefusal } from "./refusal";
import { createCardEnrollment, createCardProofs } from "./card-admission";
import { reconcileInput, reconcileOutput } from "./active-cards";
import { createActiveCardRecovery } from "./active-card-recovery";
import { createActiveCardLedger } from "./active-card-ledger";
import { createOperatorClose, operatorCloseGrantInput, operatorCloseGrantOutput, operatorCloseInput, operatorCloseOutput } from "./active-card-operator-close";
import { createHash, randomBytes } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi, type MessageDispatchHookContext, type MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { invalidBranch, isBuilderBranch } from "./branch";
import { roleName } from "./card";
import { registerGateCli } from "./cli";
import { createLaunchActivity } from "./launch-activity";
import { createMetrics, reportContract } from "./metrics";
import { createRetention } from "./retention";
import { createRoles, rolesContract } from "./roles";
import { runGh, type Gh } from "./roles-pr";
import { createPreview, previewContract } from "./preview";
import { createProcessSourceResolver, isProcessPath, type ProcessSource } from "./process-source";
import { invalidRemote, isBuilderRemote } from "./remote";
import { ghAccountPattern, textConfigSchemas } from "./config-fields";
import { branchChecks, DEFAULT_SKILLS_DIR, INSTRUCTIONS_CAP, roleStatus, sourceOf, type BranchCheck, type ProjectConfig } from "./rules-core";
import { createRulesSource, sourceContract, type RolePartResult, type RulesEnv } from "./rules-source";
import { roleCatalogResponse } from "./session-roles";
import { briefInput, createStart, machineSetting, readProcessInstructions, startInput, startOutput, startV2, startV2Input, startV2Output } from "./start";
import { hasAllowlist, modelRefusal, modelTiers, splitTarget, tierValue, type ModelTiers } from "./tiers";
import { createStaffing } from "./staffing";
import { createStaffingV2 } from "./staffing-v2";
import { createFamilyNotices } from "./family-notices";
import { createTierStart, tierStartInput, tierStartOutput } from "./tier-start";
import { createRoleStart, roleListInput, roleListOutput, roleStartInput } from "./role-start";
import { readLinkedTracker } from "./work-board";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const admission = /^agent-admission v1 token=([a-f0-9]{64})$/;
const admissionPrompt = (token: string, brief: string) => {
  const lines = brief.split("\n");
  lines.splice(1, 0, `agent-admission v1 token=${token}`);
  return lines.join("\n");
};
const sourceFields = textConfigSchemas(isAbsolute, path => !isAbsolute(path));
const unset = z.literal("");
const roleFilePath = z.string().min(1).max(500).refine(isProcessPath, "Use a file path relative to the process clone");
const roleFilesSchema = z.record(roleName, roleFilePath);
const projectValues = z.object({
  enabled: z.boolean(), method: z.enum(["script", "instruction", "card"]), instruction: z.string().max(20_000),
  instructionFile: z.string().max(500).refine(path => !path || isProcessPath(path), "Use a file path relative to the process clone"),
  templateFile: z.string().max(500).refine(path => !path || isProcessPath(path), "Use a file path relative to the process clone"),
  script: z.string().min(1).max(500), remote: z.string().max(2000).refine(isBuilderRemote, invalidRemote),
  branch: z.string().max(1024).refine(isBuilderBranch, invalidBranch),
  machine: machineSetting,
  ttlMinutes: z.number().int().min(1).max(60), modelTiers,
  catalogManagerThreadId: z.string().regex(/^(?:thr_[a-z0-9]+)?$/).optional(),
  sourceEnabled: z.boolean(), sourceClonePath: z.union([unset, sourceFields.clonePath]), sourceBranch: z.union([unset, sourceFields.branch]),
  sourceRootFile: z.union([unset, sourceFields.rootFile]), sourceSkillsDir: z.union([unset, sourceFields.skillsDir]), sourceAllowSync: z.boolean(),
  rolesEnabled: z.boolean(), roleFiles: roleFilesSchema,
  roleWrites: z.boolean(), rolePushAccount: z.string().regex(ghAccountPattern, "Use a gh account name, or leave it empty"),
}).strict();
type ProjectValues = z.infer<typeof projectValues>;
const writableProjectValues = projectValues.omit({ catalogManagerThreadId: true }).partial().strict();
type WritableProjectValues = z.infer<typeof writableProjectValues>;
const configGetInput = z.object({ projectId: z.string(), key: projectValues.keyof().optional() }).strict();
const fieldInput = <K extends keyof ProjectValues>(key: K) =>
  z.object({ projectId: z.string(), key: z.literal(key), value: projectValues.shape[key] }).strict();
const configSetInput = z.union([z.discriminatedUnion("key", [
  fieldInput("enabled"), fieldInput("method"), fieldInput("instruction"), fieldInput("script"),
  fieldInput("instructionFile"), fieldInput("templateFile"),
  fieldInput("remote"), fieldInput("branch"), fieldInput("machine"), fieldInput("ttlMinutes"),
  fieldInput("sourceEnabled"), fieldInput("sourceClonePath"), fieldInput("sourceBranch"), fieldInput("sourceRootFile"),
  fieldInput("sourceSkillsDir"), fieldInput("sourceAllowSync"), fieldInput("rolesEnabled"),
  fieldInput("roleWrites"), fieldInput("rolePushAccount"),
]), z.object({
  projectId: z.string(), key: z.string().regex(/^modelTiers\.[a-z][a-z0-9-]{0,31}$/, "Use modelTiers.<tier>, for example modelTiers.example"),
  value: z.union([tierValue, z.literal("")]),
}).strict(), z.object({
  projectId: z.string(), key: z.string().regex(/^roleFiles\.[a-z][a-z0-9-]{0,31}$/, "Use roleFiles.<role>, for example roleFiles.review"),
  value: z.union([roleFilePath, unset]),
}).strict()]);
export const rpcContract = defineRpcContract({
  "settings.read": { experimental_description: "Legacy settings read for all projects. To read one field, call config.get with projectId and key.", input: z.null(), output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), values: projectValues })) }) },
  "settings.write": { experimental_description: "Legacy partial settings write for one project. For one field, call config.set with projectId, key and value.", input: z.object({ projectId: z.string(), values: writableProjectValues }).strict(), output: projectValues },
  "config.get": { experimental_description: 'Read a project setting, e.g. {"projectId":"proj_example","key":"enabled"}. Omit key to read all fields for that project.', input: configGetInput, output: projectValues.partial() },
  "config.set": { experimental_description: 'Change one project setting, e.g. {"projectId":"proj_example","key":"ttlMinutes","value":15}. Set or remove one model tier with {"projectId":"proj_example","key":"modelTiers.example","value":"codex/model-example"} or value "".', input: configSetInput, output: projectValues.partial() },
  "tiers.start.v1": { experimental_description: "Start a root session using the first available model in a named tier from a registry project.", input: tierStartInput, output: tierStartOutput },
  "roles.list.v1": { experimental_description: 'For plugins: the roles the launch template lets the calling plugin start without a card, with the host and folder of each, e.g. {"projectId":"proj_example"}.', input: roleListInput, output: roleListOutput },
  "roles.start.v1": { experimental_description: 'For plugins: start a permitted role without a card or parent in a Card-mode project, e.g. {"projectId":"proj_example","role":"responder","tier":"simple","title":"Example","brief":"Answer the question."}.', input: roleStartInput, output: tierStartOutput },
  start: { experimental_description: 'Run the project builder in Script mode, or build the launch from a card in Card mode. Set dryRun explicitly to validate without minting or launching, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","args":[],"dryRun":true}.', input: startInput, output: startOutput },
  "activeCards.capabilities.v1": { input: z.object({}).strict(), output: z.object({ protocol: z.literal(1), cardStarts: z.literal("required") }).strict() },
  "activeCards.reconcile.v1": { input: reconcileInput, output: reconcileOutput },
  "activeCards.operatorClose.v1": { input: operatorCloseInput, output: operatorCloseOutput },
  "activeCards.operatorCloseGrant.v1": { input: operatorCloseGrantInput, output: operatorCloseGrantOutput },
  "start.v2": { experimental_description: "Run the project builder and return a launch result or a confirmed pre-mint refusal.", input: startV2Input, output: startV2Output },
  ...reportContract,
  ...previewContract,
  ...sourceContract,
  mint: {
    experimental_description: 'After following the configured workflow, mint one admission for the same project, parent and exact brief, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","brief":"Review the proposed change."}. Submit the returned prompt verbatim once. In Script and Card mode, start handles minting.',
    input: z.object({ projectId: z.string().regex(/^proj_[a-z0-9]+$/), parentThreadId: z.string().regex(/^thr_[a-z0-9]+$/), brief: briefInput }).strict(),
    output: z.object({ token: z.string(), expiresAt: z.number(), prompt: z.string() }).strict(),
  },
});

export default async function plugin(bb: BbPluginApi, env: RulesEnv & { gh?: Gh } = {}) {
  let config = await bb.storage.kv.get<Record<string, string | number | boolean>>("project-settings-v1") ?? {};
  // Writes validate the map, so only a hand-edited store can fail to parse; the rule is then off for that project.
  const storedTiers = (raw: unknown): ModelTiers => { try { return modelTiers.parse(JSON.parse(String(raw ?? "{}"))); } catch { return {}; } };
  const storedRoleFiles = (raw: unknown): Record<string, string> => { try { return roleFilesSchema.parse(JSON.parse(String(raw ?? "{}"))); } catch { return {}; } };
  const sourceConfig = (projectId: string, from = config): ProjectConfig => {
    const text = (key: string) => String(from[`${key}_${projectId}`] ?? "") || undefined;
    return {
      clonePath: text("sourceClonePath"), branch: text("sourceBranch"), rootFile: text("sourceRootFile"), skillsDir: text("sourceSkillsDir"),
      enabled: from[`sourceEnabled_${projectId}`] === true, allowSync: from[`sourceAllowSync_${projectId}`] === true,
    };
  };
  const ownRules = createRulesSource(bb, {
    projects: () => Object.keys(config).flatMap(key => key.startsWith("sourceEnabled_") ? [key.slice("sourceEnabled_".length)] : []),
    config: projectId => sourceConfig(projectId),
  }, env);
  const resolveSource = createProcessSourceResolver(bb, ownRules);
  const methodOf = (value: unknown): "script" | "instruction" | "card" => value === "script" || value === "card" ? value : "instruction";
  const policy = (projectId: string) => ({
    enabled: config[`enabled_${projectId}`] === true,
    method: methodOf(config[`method_${projectId}`]),
    instruction: String(config[`instruction_${projectId}`] ?? ""),
    instructionFile: String(config[`instructionFile_${projectId}`] ?? ""),
    templateFile: String(config[`templateFile_${projectId}`] ?? ""),
    script: String(config[`script_${projectId}`] ?? "spawn.py"),
    remote: String(config[`remote_${projectId}`] ?? ""),
    branch: String(config[`branch_${projectId}`] ?? ""),
    machine: String(config[`machine_${projectId}`] ?? ""),
    ttl: Number(config[`ttl_${projectId}`] ?? 10) * 60_000,
    modelTiers: storedTiers(config[`modelTiers_${projectId}`]),
    rolesEnabled: config[`rolesEnabled_${projectId}`] === true,
    roleFiles: storedRoleFiles(config[`roleFiles_${projectId}`]),
    roleWrites: config[`roleWrites_${projectId}`] === true,
    rolePushAccount: String(config[`rolePushAccount_${projectId}`] ?? ""),
    ...(typeof config[`catalogManagerThreadId_${projectId}`] === "string"
      ? { catalogManagerThreadId: config[`catalogManagerThreadId_${projectId}`] as string } : {}),
  });
  const view = (projectId: string) => {
    const { ttl, ...values } = policy(projectId), source = sourceConfig(projectId);
    return { ...values, ttlMinutes: ttl / 60_000, sourceEnabled: source.enabled === true,
      sourceClonePath: source.clonePath ?? "", sourceBranch: source.branch ?? "", sourceRootFile: source.rootFile ?? "",
      sourceSkillsDir: source.skillsDir ?? DEFAULT_SKILLS_DIR, sourceAllowSync: source.allowSync === true };
  };
  let writes = Promise.resolve();
  const launchInstructions = (rules: ReturnType<typeof policy>, projectId: string, parentThreadId: string | null) => {
    const parent = parentThreadId ?? "<parent-thread-id>";
    if (rules.method === "card") {
      return `Run bb agent-spawn-gate start --project ${projectId} --parent-thread ${parent} -- --card <KEY> --role <role> --tier <tier> --effort <level> --task "<text>" [--brief-file /absolute/path] [--consumers <text>] [--boundary <text>] [--reason <why>] [--environment <id> | --new-environment worktree [--base-branch <branch>]] [--permission-mode <mode>] [--plan-part <heading>]. Spawn Gate builds the brief from the card and the project's template, and mints and submits the admission. Put --dry-run before -- to validate without minting or starting.`;
    }
    if (rules.method === "script") {
      return `Use this launch script: ${rules.script}. Run bb agent-spawn-gate start --project ${projectId} --parent-thread ${parent} -- <builder args>. The plugin resolves the project's launch source, runs the builder, and mints and submits the admission. Put --dry-run before -- to validate without minting or starting.`;
    }
    return `Read and follow the current launch instructions with bb agent-spawn-gate instructions --project ${projectId}.
Call RPC mint with {"projectId":"${projectId}","parentThreadId":"${parent}","brief":"Review the proposed change."}. Save your actual request to request.json and run bb plugin rpc call ${bb.pluginId} mint --input-file request.json --json. Save the returned prompt verbatim to prompt.txt and submit it once with bb thread spawn --project ${projectId} --parent-thread ${parent} --prompt-file prompt.txt. If the prompt changes or the admission expires, mint again.`;
  };
  const spawnInstructions = (projectId: string, threadId: string | null) => {
    const rules = policy(projectId);
    if (!rules.enabled) return null;
    const tiers = Object.entries(rules.modelTiers).filter(([, value]) => typeof value === "string").map(([name]) => name).sort();
    return `Spawn Gate requires an admission for every new agent or CLI start in ${projectId}.
${launchInstructions(rules, projectId, threadId)}${hasAllowlist(rules.modelTiers) ? `
Name a model tier (${tiers.join(", ")}), never a model ID: Spawn Gate starts the tier's current model and refuses other model IDs.` : ""}
Use the configured workflow. Changing gate settings to get a child started changes the policy for every start in the project.`;
  };
  const roleSlot = (projectId: string, role: string, file: string) => {
    const src = sourceConfig(projectId);
    const path = src.clonePath ? resolve(src.clonePath, file) : file;
    const dir = src.clonePath ? resolve(path, "..") : dirname(file);
    return { src, path, header: `Your role is ${role}. Its file ${path} follows in full; do not open it again. Relative links in it resolve from ${dir}.` };
  };
  /** The characters left for a role file's text after the root, the gate text and the file's header. */
  const roleRoom = (projectId: string, header: string, identity?: BranchCheck) => {
    let root: string | null = null;
    try { root = ownRules.instructions(projectId, identity); } catch { /* measured without failed root */ }
    const gate = spawnInstructions(projectId, null);
    return INSTRUCTIONS_CAP - (root !== null ? root.length + 2 : 0) - (gate !== null ? gate.length + 2 : 0) - (header.length + 2);
  };
  const rolePart = (projectId: string, role: string, { ignoreEnabled = false, identity }: { ignoreEnabled?: boolean; identity?: BranchCheck } = {}): RolePartResult | null => {
    const rules = policy(projectId);
    if (!ignoreEnabled && (!rules.enabled || !rules.rolesEnabled)) return null;
    if (!Object.hasOwn(rules.roleFiles, role)) return null;
    const file = rules.roleFiles[role]!;
    const { src, header } = roleSlot(projectId, role, file);
    const st = roleStatus(src, file, roleRoom(projectId, header, identity), identity);
    if (st.ok) {
      return { ok: true, path: st.path, fullText: `${header}\n\n${st.text}`, length: st.text.length };
    }
    return {
      ok: false, path: st.path, reason: st.reason,
      ...(st.length !== undefined ? { length: st.length } : {}),
      fullText: `Your role is ${role}. Its file ${st.path} was not added: ${st.reason}. Read it yourself before you start.`,
    };
  };
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS admissions (thread TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS gate_token_arms (digest TEXT PRIMARY KEY, arm TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gate_admission_arms (thread TEXT PRIMARY KEY, arm TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gate_role_sessions (digest TEXT PRIMARY KEY, project TEXT NOT NULL, role TEXT NOT NULL, thread TEXT);
    CREATE INDEX IF NOT EXISTS gate_role_sessions_thread ON gate_role_sessions(project, thread);`);
  // A session started without a card has no ledger row. Its row stays, so the role text returns after compaction.
  const roleSession = db.prepare<[string, string], { role: string }>("SELECT role FROM gate_role_sessions WHERE project = ? AND thread = ?");
  // Unconsumed, expired or not: a plugin spawn that waited too long is refused, never treated as a person's window.
  const pendingRole = db.prepare<[string, string]>(
    "SELECT 1 FROM gate_role_sessions JOIN tokens USING (digest) WHERE digest = ? AND gate_role_sessions.project = ?");
  const addRoleSession = db.prepare("INSERT INTO gate_role_sessions (digest, project, role) VALUES (?, ?, ?)");
  const bindRoleSession = db.prepare("UPDATE gate_role_sessions SET thread = ? WHERE digest = ?");
  const dropRoleSession = db.prepare("DELETE FROM gate_role_sessions WHERE digest = ? AND thread IS NULL");
  const dropUnusedRoleSessions = db.prepare("DELETE FROM gate_role_sessions WHERE thread IS NULL AND digest NOT IN (SELECT digest FROM tokens)");
  const metrics = await createMetrics(bb, db);
  const ledger = createActiveCardLedger(db);
  const activity = createLaunchActivity(bb, db);
  // bb keeps one instruction provider per plugin and cuts its text at 32,768 characters, so the root goes first.
  bb.agents.contributeInstructions(({ projectId, threadId }) => {
    const role = threadId ? ledger.roleOf(projectId, threadId) ?? roleSession.get(projectId, threadId)?.role : null;
    const parts = [
      () => ownRules.instructions(projectId),
      () => role ? rolePart(projectId, role)?.fullText ?? null : null,
      () => spawnInstructions(projectId, threadId),
    ].flatMap(part => {
      try { return part() ?? []; }
      catch (error) { bb.log.warn(`Project ${projectId}: ${error instanceof Error ? error.message : error}`); return []; }
    });
    return parts.length ? parts.join("\n\n") : null;
  });
  const enrollment = createCardEnrollment(db, resolveSource, policy);
  const proofs = createCardProofs(db, ledger);
  const recovery = createActiveCardRecovery(bb, ledger);
  const requireWorkBoard = (caller: { kind: string; pluginId?: string }) => {
    if (caller.kind !== "plugin" || caller.pluginId !== "work-board") {
      throw Object.assign(new Error("This method requires Work Board."), { code: "forbidden" });
    }
  };
  const admitted = db.prepare("SELECT 1 FROM admissions WHERE thread = ?");
  const remember = db.prepare("INSERT OR IGNORE INTO admissions VALUES (?)");
  const removeToken = db.prepare("DELETE FROM tokens WHERE digest = ?");
  const revoke = db.transaction((token: string) => {
    const digest = hash(token);
    proofs.revoke(digest);
    removeToken.run(digest);
    dropRoleSession.run(digest);
  });
  const consume = db.transaction((token: string, project: string, parent: string, brief: string, thread: string, cardRequired: boolean) => {
    const digest = hash(token), briefDigest = hash(brief);
    // A token with a proof is always checked strictly, whatever the saved policy says now.
    if ((cardRequired || proofs.exists(digest)) && !proofs.matches(digest, project, parent, briefDigest, thread)) return "unverified_card";
    const result = db.prepare("DELETE FROM tokens WHERE digest = ? AND project = ? AND parent = ? AND brief = ? AND expires > ?")
      .run(digest, project, parent, briefDigest, Date.now());
    if (!result.changes) return false;
    proofs.revoke(digest);
    ledger.consume(digest, thread);
    bindRoleSession.run(thread, digest);
    remember.run(thread);
    return true;
  });
  db.exec("CREATE INDEX IF NOT EXISTS gate_tokens_expires ON tokens(expires)");
  const expiryBatch = "SELECT digest FROM tokens WHERE expires <= ? ORDER BY expires, digest LIMIT ?";
  const expireTokenProofs = db.prepare(`DELETE FROM card_admission_proofs_v1 WHERE digest IN (${expiryBatch})`);
  const expireManagerProofs = db.prepare(`DELETE FROM manager_admission_proofs_v1 WHERE digest IN (${expiryBatch})`);
  const expireTokenRows = db.prepare(`DELETE FROM tokens WHERE digest IN (${expiryBatch})`);
  const expireTokens = db.transaction((now: number, limit: number) => {
    expireTokenProofs.run(now, limit);
    expireManagerProofs.run(now, limit);
    const expired = expireTokenRows.run(now, limit).changes;
    dropUnusedRoleSessions.run();
    return expired;
  });
  const insertToken = db.transaction((digest: string, project: string, parent: string, brief: string, expiresAt: number, activeCardAttemptId?: string, verifiedCardAdmission = false, verifiedManagerAdmission = false) => {
    const now = Date.now(), briefDigest = hash(brief);
    expireTokens(now, -1);
    proofs.removeOrphans();
    db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(digest, project, parent, briefDigest, expiresAt);
    if (activeCardAttemptId) ledger.linkToken(activeCardAttemptId, digest);
    if (verifiedCardAdmission) {
      if (!activeCardAttemptId) throw cardAdmissionRequired();
      proofs.issue(digest, project, parent, briefDigest, activeCardAttemptId);
    }
    if (verifiedManagerAdmission) proofs.issueManager(digest);
  });
  const mint = async ({ projectId, parentThreadId, brief, activeCardAttemptId, verifiedCardAdmission, verifiedManagerAdmission }: {
    projectId: string; parentThreadId: string; brief: string; activeCardAttemptId?: string; verifiedCardAdmission?: boolean; verifiedManagerAdmission?: boolean;
  }, verifySource?: () => Promise<void>) => {
    const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
    if (parent.projectId !== projectId) throw new Error("Use a parent thread in the requested project, or change projectId to match the parent");
    if (verifySource) await verifySource();
    const token = randomBytes(32).toString("hex"), expiresAt = Date.now() + policy(projectId).ttl;
    insertToken(hash(token), projectId, parentThreadId, brief, expiresAt, activeCardAttemptId, verifiedCardAdmission, verifiedManagerAdmission);
    return { token, expiresAt, prompt: admissionPrompt(token, brief) };
  };
  const addRoleAdmission = db.transaction((digest: string, project: string, role: string, brief: string, expiresAt: number) => {
    // No parent: `mint` requires one, so no ordinary admission matches a parentless start.
    insertToken(digest, project, "", brief, expiresAt, undefined, false, true);
    addRoleSession.run(digest, project, role);
  });
  const admitRole = (projectId: string, role: string, brief: string) => {
    const token = randomBytes(32).toString("hex");
    addRoleAdmission(hash(token), projectId, role, brief, Date.now() + policy(projectId).ttl);
    return { prompt: admissionPrompt(token, brief), revoke: () => revoke(token) };
  };
  const requireProject = async (projectId: string) => {
    if (!(await bb.sdk.projects.list()).some(project => project.id === projectId)) throw new Error("Unknown project. Run bb project list and pass an existing project ID");
  };
  const instructionText = async (rules: ReturnType<typeof policy>, source: ProcessSource | null, signal?: AbortSignal) => {
    if (source) return readProcessInstructions(source, rules.instructionFile, signal);
    if (!rules.instruction.trim()) throw new Error("Configure launch instructions with a nonempty instruction field in Spawn Gate before minting");
    return rules.instruction;
  };
  const readInstructions = async (projectId: string, signal?: AbortSignal) => {
    await requireProject(projectId);
    const rules = policy(projectId);
    if (rules.method !== "instruction") throw new Error("Use bb agent-spawn-gate start for projects in Script or Card mode.");
    const source = await resolveSource(projectId, { signal });
    return {
      instruction: await instructionText(rules, source, signal),
      ...(source ? { sourceBranch: source.branch, sourceCommit: source.commit } : {}),
    };
  };
  /** For one write: checks targets against their providers' catalogs, reading each catalog once. */
  const catalogCheck = (projectId: string) => {
    const lists = new Map<string, Set<string>>();
    return async (target: string) => {
      const { providerId, model } = splitTarget(target);
      let models = lists.get(providerId);
      if (!models) {
        const unverified = (reason: string) => new Error(`Cannot verify ${providerId}'s model list on the bb server (${reason}). Check bb provider models ${providerId}, then retry.`);
        const catalog = await bb.sdk.providers.models({ providerId, projectId })
          .catch((error: unknown) => { throw unverified(error instanceof Error ? error.message : String(error)); });
        if (catalog.modelLoadError) throw unverified(catalog.modelLoadError.detail ?? catalog.modelLoadError.code);
        if (!catalog.models.length) throw unverified("empty list");
        lists.set(providerId, models = new Set(catalog.models.map(entry => entry.id)));
      }
      if (!models.has(model)) throw new Error(`${model} is not in ${providerId}'s model list. Run bb provider models ${providerId} and use a listed ID.`);
    };
  };
  const writeProject = async (projectId: string, update: WritableProjectValues | ((current: ProjectValues) => WritableProjectValues)) => {
    await requireProject(projectId);
    const write = writes.then(async () => {
      const values = typeof update === "function" ? update(view(projectId)) : update;
      if (values.modelTiers) {
        const current = policy(projectId).modelTiers, requireCatalogModel = catalogCheck(projectId);
        for (const [tier, target] of Object.entries(modelTiers.parse(values.modelTiers))) {
          const previous = current[tier];
          const known = new Set(previous === undefined ? [] : Array.isArray(previous) ? previous : [previous]);
          for (const item of Array.isArray(target) ? target : [target]) if (!known.has(item)) await requireCatalogModel(item);
        }
      }
      const next = { ...config };
      for (const [key, value] of Object.entries(values)) {
        next[`${key === "ttlMinutes" ? "ttl" : key}_${projectId}`] =
          key === "modelTiers" || key === "roleFiles" ? JSON.stringify(value) : value as string | number | boolean;
      }
      const sourceKeys = Object.keys(values).filter(key => key.startsWith("source"));
      const previous = sourceConfig(projectId), proposed = sourceConfig(projectId, next);
      if (sourceKeys.length && proposed.enabled) {
        if (!sourceOf(proposed)) throw new Error("Set sourceClonePath, sourceBranch and sourceRootFile before turning sourceEnabled on; they cannot be emptied while it is on");
        const clashes = previous.enabled ? null : ownRules.clashes(projectId, proposed);
        if (clashes?.size) throw new Error("Not enabled: skills also in another enabled project: " + [...clashes].map(([n, p]) => `${n} (${p})`).join(", "));
      }
      const proposedRolesEnabled = next[`rolesEnabled_${projectId}`] === true;
      if (("rolesEnabled" in values || "sourceClonePath" in values || "sourceBranch" in values) && proposedRolesEnabled && (!proposed.clonePath || !proposed.branch)) {
        throw new Error("Set sourceClonePath and sourceBranch before turning rolesEnabled on; they cannot be emptied while it is on");
      }
      await bb.storage.kv.set("project-settings-v1", next);
      config = next;
      if (sourceKeys.length) {
        for (const key of sourceKeys) bb.log.info(`Project ${projectId}: ${key} set to ${JSON.stringify(values[key as keyof WritableProjectValues])}`);
        ownRules.changed(projectId, previous);
      }
      return view(projectId);
    });
    writes = write.then(() => {}, () => {});
    return write;
  };
  const configGet = async (input: unknown) => {
    const { projectId, key } = configGetInput.parse(input);
    await requireProject(projectId);
    const values = view(projectId);
    if (!key) return values;
    const value = values[key];
    return value === undefined ? {} : { [key]: value };
  };
  const configSet = async (input: unknown) => {
    const parsed = configSetInput.parse(input);
    if (parsed.key.startsWith("modelTiers.")) {
      const tier = parsed.key.slice("modelTiers.".length), value = parsed.value as string | string[];
      const values = await writeProject(parsed.projectId, ({ modelTiers: { [tier]: _, ...rest } }) => ({ modelTiers: value ? { ...rest, [tier]: value } : rest }));
      return { modelTiers: values.modelTiers };
    }
    if (parsed.key.startsWith("roleFiles.")) {
      const role = parsed.key.slice("roleFiles.".length), value = parsed.value as string;
      const values = await writeProject(parsed.projectId, ({ roleFiles }) => {
        const next = { ...roleFiles };
        if (value) next[role] = value;
        else delete next[role];
        return { roleFiles: next };
      });
      return { roleFiles: values.roleFiles };
    }
    const { projectId, key, value } = parsed as z.infer<typeof configSetInput> & { key: Exclude<keyof WritableProjectValues, "modelTiers" | "roleFiles"> };
    const values = await writeProject(projectId, { [key]: value });
    return { [key]: values[key] };
  };
  const roles = createRoles(bb, {
    policy, source: projectId => sourceConfig(projectId), requireProject, rolePart,
    setRoleFiles: (projectId, update) => writeProject(projectId, ({ roleFiles }) => ({ roleFiles: update(roleFiles) })),
    room: (projectId, role, file, identity) => roleRoom(projectId, roleSlot(projectId, role, file).header, identity),
    sync: projectId => ownRules.get({ projectId, sync: true }),
    gh: env.gh ?? runGh,
  });
  const start = createStart(bb, mint, policy, revoke, metrics, enrollment.resolve, undefined, ledger, activity);
  await ownRules.load();
  bb.agents.configure(({ project }) => ({ skills: ["spawn-gate", ...ownRules.skills(project.id)], tools: [] }));
  const readRoleCatalog = async (projectId: string, signal: AbortSignal) => {
    try {
      const tracker = await readLinkedTracker(bb.sdk, projectId, signal);
      const response = await bb.sdk.plugins.callRpc({
        pluginId: "work-board", method: "config.get", input: { projectId: tracker, key: "sessionRoles" },
        outputSchema: roleCatalogResponse, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      const parsed = roleCatalogResponse.safeParse(response);
      if (parsed.success && parsed.data.projectId === tracker) {
        return { available: true, catalog: parsed.data.values.sessionRoles };
      }
    } catch {
      signal.throwIfAborted();
    }
    return { available: false, catalog: [] as { key: string; label: string }[] };
  };
  const rolesInfo = async (projectId: string, signal: AbortSignal, identity: BranchCheck) => {
    const rules = policy(projectId);
    const { available, catalog } = await readRoleCatalog(projectId, signal);
    const order = new Map(catalog.map((entry, index) => [entry.key, index]));
    const labels = new Map(catalog.map(entry => [entry.key, entry.label]));
    const keys = Object.keys(rules.roleFiles).sort((a, b) => {
      const ia = order.get(a), ib = order.get(b);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.localeCompare(b);
    });
    const files = keys.map(role => {
      const file = rules.roleFiles[role]!;
      const label = labels.get(role) ?? role;
      const res = rolePart(projectId, role, { ignoreEnabled: true, identity })!;
      return { role, label, file, ok: res.ok, length: res.length ?? null, reason: res.ok ? null : res.reason };
    });
    return { enabled: rules.rolesEnabled, gateEnabled: rules.enabled, catalogAvailable: available, catalog, files };
  };
  const sourceDetail = async (projectId: string, signal: AbortSignal) => {
    await requireProject(projectId);
    const identity = branchChecks();
    const roles = await rolesInfo(projectId, signal, identity);
    if (ownRules.enabled(projectId)) return { supplier: "own" as const, detail: ownRules.detail(projectId, identity).detail, roles };
    return { supplier: "none" as const, detail: null, roles };
  };
  // A prior activation can have persisted admission without claiming dispatch.
  // This compare-and-set fences that attempt even if another process is still preparing it.
  for (const row of ledger.preDispatch()) ledger.transition(row.localId, row.phase, "no_start");
  // Staffing launches are removed and nothing registers a way to start one. The receipt stores still run so
  // that records of earlier launches recover, reconcile and close as before.
  const noStaffingLaunch = async (): Promise<void> => { throw new Error("Staffing launches are removed."); };
  const staffing = createStaffing(bb, db, noStaffingLaunch, attemptId => {
    const row = ledger.get(`staffing:${attemptId}`);
    return !!row && !row.childId && (row.phase === "no_start" || row.phase === "released");
  }, () => false);
  const familyNotices = createFamilyNotices(bb, db);
  familyNotices.start();
  const v2 = createStaffingV2(bb, db, noStaffingLaunch, () => false, attemptId => {
    const row = ledger.get(`staffing-v2:${attemptId}`);
    return !!row && !row.childId && row.phase === "released";
  }, familyNotices.note);
  async function recoverStaffingReceipt(row: NonNullable<ReturnType<typeof ledger.get>>, threadId: string, signal: AbortSignal) {
    if (row.localId.startsWith("staffing:")) {
      staffing.recovered(row.attemptId, threadId, true);
      return;
    }
    if (!row.localId.startsWith("staffing-v2:")) return;
    const thread = await bb.sdk.threads.get({ threadId, signal }).catch(() => null);
    if (!thread || thread.id !== threadId || thread.projectId !== row.bbProjectId || thread.parentThreadId !== row.parentThreadId) return;
    const environment = thread.environmentId ? await bb.sdk.environments.get({ environmentId: thread.environmentId, signal }).catch(() => null) : null;
    v2.recovered(row.attemptId, { threadId, hostId: environment?.hostId ?? null,
      environmentId: thread.environmentId ?? null }, row.phase === "released" ? "unconfirmed" : "confirmed");
  }
  const operatorClose = createOperatorClose(bb, db, ledger, staffing.recovered);
  const recoveryStop = new AbortController();
  let scanning = false;
  async function recoverOutstanding() {
    if (scanning || recoveryStop.signal.aborted) return;
    scanning = true;
    try {
      for (const row of ledger.pending()) {
        if (recoveryStop.signal.aborted) break;
        const signal = AbortSignal.any([recoveryStop.signal, AbortSignal.timeout(10_000)]);
        if (!row.reservationId) {
          const childId = await recovery.recoverOff(row, signal).catch(() => undefined);
          if (childId) await recoverStaffingReceipt(row, childId, signal);
          continue;
        }
        const result = await recovery.reconcile(row.attemptId, row.reservationId, signal).catch(() => undefined);
        if (result?.status === "attached" && result.threadId) await recoverStaffingReceipt(row, result.threadId, signal);
      }
      for (const attemptId of v2.pending()) {
        if (recoveryStop.signal.aborted) break;
        const row = ledger.get(`staffing-v2:${attemptId}`);
        if (row?.childId && (row.phase === "attached" || row.phase === "released")) {
          await recoverStaffingReceipt(row, row.childId, AbortSignal.any([recoveryStop.signal, AbortSignal.timeout(10_000)]));
        }
      }
    } finally { scanning = false; }
  }
  const recoveryTimer = setInterval(() => void recoverOutstanding().catch(() => undefined), 60_000);
  recoveryTimer.unref();
  bb.onDispose(() => { recoveryStop.abort(); clearInterval(recoveryTimer); });
  void recoverOutstanding().catch(() => undefined);
  createRetention(bb, db, expireTokens, metrics.invalidateReports).schedule();
  const roleStart = createRoleStart(bb, {
    policy, resolveSource: enrollment.resolve, rootProblem: ownRules.rootProblem, rolePart, admit: admitRole, activity,
    record: (projectId, reason) => metrics.record(projectId, "start", reason),
  });
  const readActivity = async (projectId: string, windowMs: number) => {
    await requireProject(projectId);
    return activity.read(projectId, windowMs, policy(projectId).enabled);
  };
  const clearOpenSpawns = async (projectId: string, callerThreadId: string | undefined) => {
    await requireProject(projectId);
    const spawnedAt = activity.clear(projectId);
    bb.log.info(`Project ${projectId}: ${spawnedAt.length} open spawn(s) cleared by ${callerThreadId ?? "a caller outside a thread"}`);
    return { projectId, cleared: spawnedAt.length, spawnedAt };
  };
  registerGateCli(bb, { start, activity: readActivity, clearOpenSpawns, report: metrics.report, cardReport: metrics.cardReport, configGet, configSet, readInstructions, checkSource: ownRules.report, getSource: ownRules.get });
  const briefPreview = createPreview(bb, start, policy, spawnInstructions, ownRules, rolePart);
  bb.rpc.register(rpcContract, {
    async "settings.read"() {
      return { projects: (await bb.sdk.projects.list()).map(project => ({ id: project.id, name: project.name, values: view(project.id) })) };
    },
    "settings.write": ({ projectId, values }) => writeProject(projectId, values),
    "config.get": configGet,
    "config.set": configSet,
    "source.get": input => ownRules.get(input),
    "source.detail": ({ projectId }, context) => sourceDetail(projectId, context.experimental_signal),
    "preview.options": ({ projectId }, context) => briefPreview.options(projectId, context.experimental_signal),
    preview: (input, context) => briefPreview.preview(input, context.experimental_signal),
    "tiers.start.v1": (input, context) => createTierStart(bb, policy, activity)(input, context.experimental_signal),
    "roles.list.v1": (input, context) => roleStart.list(input, context.experimental_caller, context.experimental_signal),
    "roles.start.v1": (input, context) => roleStart.start(input, context.experimental_caller, context.experimental_signal),
    mint: (input, context) => mint(input, async () => {
      const rules = policy(input.projectId);
      const source = await enrollment.resolve(input.projectId, { signal: context.experimental_signal, sync: true });
      if (source?.cardAdmissionRequired) throw cardAdmissionRequired();
      if (rules.method === "instruction") await instructionText(rules, source, context.experimental_signal);
    }).catch(error => {
      if (error instanceof StartRefusal && isCardAdmissionRefusal(error)) {
        throw new experimental_PluginRpcRefusal({
          code: error.retryable ? "conflict" : "forbidden",
          message: `${error.reasonCode}: ${error.message}`,
        });
      }
      throw error;
    }),
    start: (input, context) => start(input, context.experimental_signal).catch(error => {
      if (error instanceof StartRefusal && ["provider_not_ready", "capacity_unavailable"].includes(error.reasonCode)) {
        // Work Board's legacy contract recognises these prefixes as retryable.
        throw new Error(error.message.startsWith('Provider "') ? error.message : `Provider pace unavailable: ${error.message}`);
      }
      if (error instanceof StartRefusal && (isCardParentRefusal(error) || isCardAdmissionRefusal(error))) {
        // The uncapped Work Board scheduler recognizes the legacy Builder envelope as a definite refusal.
        throw new Error(`Builder refused: ${error.message} ${JSON.stringify({ reasonCode: error.reasonCode })}`);
      }
      throw error;
    }),
    "activeCards.capabilities.v1": (_input, context) => {
      requireWorkBoard(context.experimental_caller);
      return { protocol: 1 as const, cardStarts: "required" as const };
    },
    "activeCards.operatorCloseGrant.v1": (input, context) => {
      requireWorkBoard(context.experimental_caller);
      return operatorClose.install(input);
    },
    "activeCards.operatorClose.v1": (input, context) => {
      requireWorkBoard(context.experimental_caller);
      return operatorClose.close(input, context.experimental_signal);
    },
    "activeCards.reconcile.v1": async ({ attemptId, reservationId }, context) => {
      requireWorkBoard(context.experimental_caller);
      const result = await recovery.reconcile(attemptId, reservationId, context.experimental_signal, true);
      const row = ledger.byReservation(attemptId, reservationId);
      if (result.status === "attached" && result.threadId && row) {
        await recoverStaffingReceipt(row, result.threadId, context.experimental_signal);
      }
      return result;
    },
    "start.v2": (input, context) => {
      if (input.workBoardLaunchId && (input.dryRun || context.experimental_caller.kind !== "plugin" ||
        context.experimental_caller.pluginId !== "work-board")) {
        throw Object.assign(new Error("Work Board launch correlation requires an authenticated live start."), { code: "forbidden" });
      }
      return startV2(start, input, context.experimental_signal);
    },
    report: metrics.report,
  }, { experimental_discoverable: true });
  // Another plugin may read the roles, but only the page changes them.
  const requireOwnerApp = (caller: { kind: string }) => {
    if (caller.kind === "plugin") throw Object.assign(new Error("Roles are changed on the Spawn Gate page, not by a plugin."), { code: "forbidden" });
  };
  bb.rpc.register(rolesContract, {
    "roles.list": ({ projectId }, context) => roles.list(projectId, context.experimental_signal),
    "roles.read": ({ projectId, role, commit }, context) => roles.read(projectId, role, commit, context.experimental_signal),
    "roles.history": ({ projectId, role }, context) => roles.history(projectId, role, context.experimental_signal),
    "roles.save": ({ projectId, role, text, expected }, context) => {
      requireOwnerApp(context.experimental_caller);
      return roles.save(projectId, role, text, expected, context.experimental_signal);
    },
    "roles.add": (input, context) => {
      requireOwnerApp(context.experimental_caller);
      return roles.add(input, context.experimental_signal);
    },
    "roles.delete": ({ projectId, role }, context) => {
      requireOwnerApp(context.experimental_caller);
      return roles.delete(projectId, role, context.experimental_signal);
    },
  });
  // The host decides within 10 seconds and refuses the start when a hook is late, so this handler reads only
  // local state: its saved policy check, its own database and, for a thread with history, the host's local
  // event log within a short limit. It never reads the process source, Git or a provider.
  // The two failures are told apart by stable codes only; the SDK's error text is never copied.
  const startedBefore = async (threadId: string): Promise<"started" | "none" | "history_timeout" | "history_unavailable"> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 1_000);
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    aborted.catch(() => {});
    const read = (args: { types: readonly ["thread/identity"] | readonly ["turn/started"]; order?: "asc"; afterSeq?: string }) =>
      Promise.race([bb.sdk.threads.events.list({ threadId, ...args, limit: "1", signal: controller.signal }), aborted]);
    try {
      // A provider session writes thread/identity, then the session runs turns of its own. A fork also holds its
      // source's turns, but they are copied before its identity, so only a later turn counts.
      const [identity] = await read({ types: ["thread/identity"], order: "asc" });
      if (!identity) return "none";
      const turns = await read({ types: ["turn/started"], afterSeq: String(identity.seq) });
      return turns.length > 0 ? "started" : "none";
    } catch { return timedOut ? "history_timeout" : "history_unavailable"; } finally { clearTimeout(timer); }
  };
  const historyRefusals = {
    history_timeout: "The thread's history did not answer within one second.",
    history_unavailable: "The thread's history could not be read.",
  } as const;
  const gateDispatch = async (ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> => {
    // Answered before the policy is built: building it parses and checks the project's tier and role maps.
    if (config[`enabled_${ctx.project.id}`] !== true || admitted.get(ctx.thread.id)) return { action: "proceed" };
    const rules = policy(ctx.project.id);
    const lines = ctx.input.text.split("\n"), parent = ctx.parentThreadId, token = admission.exec(lines[1] ?? "")?.[1];
    // A plugin's role start has no parent, and its admission is spent however the host labels the spawn.
    const roleStarting = !!token && pendingRole.get(hash(token), ctx.project.id) !== undefined;
    // Core labels agent CLI starts as user/no-sender; only non-CLI human windows are exempt, and before any history read.
    if (!roleStarting && ctx.initiator === "user" && ctx.senderThreadId === null && ctx.parentThreadId === null && ctx.origin !== "cli" && ctx.origin !== "mixed") {
      remember.run(ctx.thread.id);
      return { action: "proceed" };
    }
    // A pending thread's first start-turn is a new session. The host also starts turns on idle existing
    // threads, so the attempt alone does not say which one this is.
    const firstDispatch = ctx.thread.status === "pending" && ctx.attempt === "start-turn";
    if (!firstDispatch) {
      // Existing provider sessions predate this gate; rejected starts have no identity and turn of their own.
      const started = await startedBefore(ctx.thread.id);
      if (started === "history_timeout" || started === "history_unavailable") {
        metrics.record(ctx.project.id, "dispatch", started, { parentThreadId: ctx.parentThreadId });
        return { action: "reject", message: `Spawn Gate (${started}): ${historyRefusals[started]} Send the message again.` };
      }
      if (started === "started") {
        remember.run(ctx.thread.id);
        return { action: "proceed" };
      }
      // An admission opens a new session. An existing thread that never started is not one, so it never
      // reaches the token: consuming it there would bind the wrong child to an in-flight attempt.
      metrics.record(ctx.project.id, "dispatch", "existing_thread_not_started", { parentThreadId: ctx.parentThreadId });
      return { action: "reject", message: "Spawn Gate (existing_thread_not_started): An admission starts a new thread. This thread exists but has not started, so it cannot use one." };
    }
    // Checked before the admission is consumed, so a refused start can retry with a tier.
    const refusal = hasAllowlist(rules.modelTiers)
      ? modelRefusal(rules.modelTiers, ctx.requestedExecution.providerId, ctx.requestedExecution.model) : null;
    if (refusal) {
      metrics.record(ctx.project.id, "dispatch", refusal.reasonCode, { parentThreadId: ctx.parentThreadId });
      return { action: "reject", message: `Spawn Gate: ${refusal.message}` };
    }
    const hasMarker = lines[1]?.startsWith("agent-admission ");
    lines.splice(1, 1);
    if (token && (parent || roleStarting)) {
      // A token with a proof is checked against that proof alone, strictly, so a template change or a missing
      // saved check cannot strand a launch `start` already verified. Any other token needs the saved check.
      let required = false;
      if (!proofs.exists(hash(token))) {
        try {
          required = enrollment.savedRequired(ctx.project.id);
        } catch (error) {
          if (!(error instanceof StartRefusal)) throw error;
          metrics.record(ctx.project.id, "dispatch", error.reasonCode, { parentThreadId: parent });
          return { action: "reject", message: `Spawn Gate (${error.reasonCode}): ${error.message}` };
        }
      }
      const result = consume(token, ctx.project.id, parent ?? "", lines.join("\n"), ctx.thread.id, required);
      if (result === true) return { action: "proceed" };
      if (result === "unverified_card") {
        const error = cardAdmissionRequired();
        metrics.record(ctx.project.id, "dispatch", error.reasonCode, { parentThreadId: parent });
        return { action: "reject", message: `Spawn Gate (${error.reasonCode}): ${error.message}` };
      }
    }
    metrics.record(ctx.project.id, "dispatch", hasMarker ? "invalid_admission" : "missing_admission", { parentThreadId: ctx.parentThreadId });
    bb.log.info(`Rejected start ${ctx.thread.id} in ${ctx.project.id} (${ctx.thread.providerId}, ${ctx.initiator})`);
    const problem = !parent && !roleStarting ? "Choose a parent thread in this project." : hasMarker
      ? "Admission is invalid for this start. Obtain a fresh admission for this project, parent and exact brief."
      : "This start needs a fresh admission.";
    return { action: "reject", message: `Spawn Gate: ${problem} ${launchInstructions(rules, ctx.project.id, parent)}` };
  };
  bb.experimental_hooks.on("message.dispatch", async (ctx: MessageDispatchHookContext) => {
    const decision = await gateDispatch(ctx);
    // A pending thread's first start-turn is a new session, whoever started it.
    if (decision.action === "proceed" && ctx.thread.status === "pending" && ctx.attempt === "start-turn") activity.dispatched(ctx.project.id);
    return decision;
  });
}
