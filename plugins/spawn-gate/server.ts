import { cardAdmissionRequired, isCardAdmissionRefusal, isCardParentRefusal, isWorkBoardBuilderRefusal, StartRefusal } from "./refusal";
import { createCardEnrollment, createCardProofs } from "./card-admission";
import { reconcileInput, reconcileOutput } from "./active-cards";
import { createActiveCardRecovery } from "./active-card-recovery";
import { createActiveCardLedger } from "./active-card-ledger";
import { createOperatorClose, operatorCloseGrantInput, operatorCloseGrantOutput, operatorCloseInput, operatorCloseOutput } from "./active-card-operator-close";
import { createHash, randomBytes } from "node:crypto";
import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi, type MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { invalidBranch, isBuilderBranch } from "./branch";
import { parseTemplate, roleName } from "./card";
import type { ExperimentAssignment } from "./experiment";
import { registerGateCli } from "./cli";
import { createMetrics, reportContract } from "./metrics";
import { createRetention } from "./retention";
import { defaultPaceThreshold } from "./pace";
import { createProcessSourceResolver, isProcessPath, type ProcessSource } from "./process-source";
import { invalidRemote, isBuilderRemote } from "./remote";
import { briefInput, createStart, machineSetting, readProcessInstructions, startInput, startOutput, startV2, startV2Input, startV2Output } from "./start";
import { modelRefusal, modelTiers, splitTarget, tierTarget, type ModelTiers } from "./tiers";
import { readWorkBoardBuilderConfig, registerWorkBoardOwnerTool } from "./work-board-owners";
import { createBuilderOwnerNotices } from "./work-board-owner-notices";
import { readCatalogProjectManager, workBoardBuilderPath } from "./work-board";
import { createProfiles, profileListInput, profileListOutput, profileSettingsOutput, profileWriteInput, profileWriteOutput } from "./profiles";
import { attemptInput, createStaffing, staffingOutcomeOutput, staffingStartOutput, StaffingRefusal } from "./staffing";
import { staffingSelection, staffingTier } from "./staffed-launch";
import { createStaffingV2, requireWorkBoard as requireStaffingPeer, StaffingV2Hold, StaffingV2Refusal } from "./staffing-v2";
import { catalogV2, gateCapabilitiesV2, capabilitiesV2Input, startV2Output as staffingV2StartOutput,
  outcomeV2Output as staffingV2OutcomeOutput, staffMethodsV2, requestedEffort, strength } from "./staffing-v2-wire";
import { createStrengthCatalog, strengthCatalogInput, strengthSettings, strengthWrite, strengthWriteResult } from "./strength-catalog";
import { choosePair, discoverPair, type ModelReads } from "./staffing-v2-selection";
import { createFamilyNotices } from "./family-notices";
import { createQuotaHoldNotices } from "./quota-hold-notices";
import { selectCandidate } from "./selection";
import { assertNoSecretsInValue } from "./secret-guard";
import { resolveMachine } from "./placement";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const admission = /^agent-admission v1 token=([a-f0-9]{64})$/;
const projectValues = z.object({
  enabled: z.boolean(), method: z.enum(["script", "instruction", "card"]), instruction: z.string().max(20_000),
  instructionFile: z.string().max(500).refine(path => !path || isProcessPath(path), "Use a file path relative to the process clone"),
  templateFile: z.string().max(500).refine(path => !path || isProcessPath(path), "Use a file path relative to the process clone"),
  script: z.string().min(1).max(500), remote: z.string().max(2000).refine(isBuilderRemote, invalidRemote),
  branch: z.string().max(1024).refine(isBuilderBranch, invalidBranch),
  machine: machineSetting,
  planPartExperimentRole: z.union([roleName, z.literal("")]),
  ttlMinutes: z.number().int().min(1).max(60), modelTiers,
  catalogManagerThreadId: z.string().regex(/^(?:thr_[a-z0-9]+)?$/).optional(),
}).strict();
type ProjectValues = z.infer<typeof projectValues>;
const writableProjectValues = projectValues.omit({ catalogManagerThreadId: true }).partial().strict();
type WritableProjectValues = z.infer<typeof writableProjectValues>;
const configGetInput = z.object({ projectId: z.string(), key: projectValues.keyof().optional() }).strict();
const fieldInput = <K extends keyof ProjectValues>(key: K) =>
  z.object({ projectId: z.string(), key: z.literal(key), value: projectValues.shape[key] }).strict();
const configSetInput = z.union([z.discriminatedUnion("key", [
  fieldInput("enabled"), fieldInput("method"), fieldInput("instruction"), fieldInput("script"),
  fieldInput("instructionFile"), fieldInput("templateFile"), fieldInput("planPartExperimentRole"),
  fieldInput("remote"), fieldInput("branch"), fieldInput("machine"), fieldInput("ttlMinutes"),
]), z.object({
  projectId: z.string(), key: z.string().regex(/^modelTiers\.[a-z][a-z0-9-]{0,31}$/, "Use modelTiers.<tier>, for example modelTiers.example"),
  value: z.union([tierTarget, z.literal("")]),
}).strict()]);
export const rpcContract = defineRpcContract({
  "settings.read": { experimental_description: "Legacy settings read for all projects. To read one field, call config.get with projectId and key.", input: z.null(), output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), values: projectValues })) }) },
  "settings.write": { experimental_description: "Legacy partial settings write for one project. For one field, call config.set with projectId, key and value.", input: z.object({ projectId: z.string(), values: writableProjectValues }).strict(), output: projectValues },
  "config.get": { experimental_description: 'Read a project setting, e.g. {"projectId":"proj_example","key":"enabled"}. Omit key to read all fields for that project.', input: configGetInput, output: projectValues.partial() },
  "config.set": { experimental_description: 'Change one project setting, e.g. {"projectId":"proj_example","key":"ttlMinutes","value":15}. Set or remove one model tier with {"projectId":"proj_example","key":"modelTiers.example","value":"codex/model-example"} or value "".', input: configSetInput, output: projectValues.partial() },
  start: { experimental_description: 'Run the project builder in Script mode, or build the launch from a card in Card mode. Set dryRun explicitly to validate without minting or launching, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","args":[],"dryRun":true}.', input: startInput, output: startOutput },
  "activeCards.capabilities.v1": { input: z.object({}).strict(), output: z.object({ protocol: z.literal(1), cardStarts: z.literal("required") }).strict() },
  "activeCards.reconcile.v1": { input: reconcileInput, output: reconcileOutput },
  "activeCards.operatorClose.v1": { input: operatorCloseInput, output: operatorCloseOutput },
  "activeCards.operatorCloseGrant.v1": { input: operatorCloseGrantInput, output: operatorCloseGrantOutput },
  "start.v2": { experimental_description: "Run the project builder and return a launch result or a confirmed pre-mint refusal.", input: startV2Input, output: startV2Output },
  "profiles.list.v1": { input: profileListInput, output: profileListOutput },
  "profiles.settings.read": { input: profileListInput, output: profileSettingsOutput },
  "profiles.settings.write": { input: profileWriteInput, output: profileWriteOutput },
  "staffing.start.v1": { input: attemptInput, output: staffingStartOutput },
  "staffing.emergency.start.v1": { input: attemptInput, output: staffingStartOutput },
  "staffing.outcome.v1": { input: attemptInput, output: staffingOutcomeOutput },
  "staffing.capabilities.v2": { input: capabilitiesV2Input, output: gateCapabilitiesV2 },
  "strength.settings.read": { input: strengthCatalogInput, output: strengthSettings },
  "strength.settings.write": { input: strengthWrite, output: strengthWriteResult },
  "staffing.catalog.v2": { input: z.strictObject({ projectId: z.string().min(1) }), output: catalogV2 },
  "staffing.start.v2": { input: attemptInput, output: staffingV2StartOutput },
  "staffing.emergency.start.v2": { input: attemptInput, output: staffingV2StartOutput },
  "staffing.outcome.v2": { input: attemptInput, output: staffingV2OutcomeOutput },
  ...reportContract,
  mint: {
    experimental_description: 'After following the configured workflow, mint one admission for the same project, parent and exact brief, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","brief":"Review the proposed change."}. Submit the returned prompt verbatim once. In Script and Card mode, start handles minting.',
    input: z.object({ projectId: z.string().regex(/^proj_[a-z0-9]+$/), parentThreadId: z.string().regex(/^thr_[a-z0-9]+$/), brief: briefInput }).strict(),
    output: z.object({ token: z.string(), expiresAt: z.number(), prompt: z.string() }).strict(),
  },
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    staffingV2Enabled: { type: "boolean", label: "Staffing v2 dispatch", default: false,
      description: "Enable after both peers are installed and previous staffing attempts are reconciled." },
    catalogManagerThreadId: { type: "string", label: "Host catalog manager thread ID", default: "",
      experimental_schema: z.string().regex(/^(?:thr_[a-z0-9]+)?$/) },
    paceThreshold: {
      type: "number", label: "Weekly provider pace threshold", default: defaultPaceThreshold,
      description: "At this ratio or higher, apply the role's provider pace fallback or refusal policy.",
      experimental_schema: z.number().min(1),
    },
  });
  let config = await bb.storage.kv.get<Record<string, string | number | boolean>>("project-settings-v1") ?? {};
  // Writes validate the map, so only a hand-edited store can fail to parse; the rule is then off for that project.
  const storedTiers = (raw: unknown): ModelTiers => { try { return modelTiers.parse(JSON.parse(String(raw ?? "{}"))); } catch { return {}; } };
  const resolveSource = createProcessSourceResolver(bb);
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
    planPartExperimentRole: String(config[`planPartExperimentRole_${projectId}`] ?? ""),
    modelTiers: storedTiers(config[`modelTiers_${projectId}`]),
    ...(typeof config[`catalogManagerThreadId_${projectId}`] === "string"
      ? { catalogManagerThreadId: config[`catalogManagerThreadId_${projectId}`] as string } : {}),
  });
  const view = (projectId: string) => { const { ttl, ...values } = policy(projectId); return { ...values, ttlMinutes: ttl / 60_000 }; };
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
  bb.agents.contributeInstructions(({ projectId, threadId }) => {
    const rules = policy(projectId);
    if (!rules.enabled) return null;
    const tiers = Object.keys(rules.modelTiers).sort();
    return `Spawn Gate requires an admission for every new agent or CLI start in ${projectId}.
${launchInstructions(rules, projectId, threadId)}${tiers.length ? `
Name a model tier (${tiers.join(", ")}), never a model ID: Spawn Gate starts the tier's current model and refuses other model IDs.` : ""}
Use the configured workflow. Changing gate settings to get a child started changes the policy for every start in the project.`;
  });
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS admissions (thread TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS gate_token_arms (digest TEXT PRIMARY KEY, arm TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gate_admission_arms (thread TEXT PRIMARY KEY, arm TEXT NOT NULL);`);
  const metrics = await createMetrics(bb, db);
  // A launch ended by the operator close is not a staffed success: its child never became a working session.
  const staffedSuccess = (key: string, childId: string, at?: string | null) => {
    if (!ledger.operatorClosed(key)) metrics.recordStaffedSuccess(key, childId, at);
  };
  const ledger = createActiveCardLedger(db, staffedSuccess);
  // A child the ledger bound but whose staffed event never landed (a swallowed write failure) gets it here.
  const staffedChildren = db.prepare<[], { key: string; childId: string; at: string | null }>(`
    SELECT m.attempt_key AS key, l.child_id AS childId, l.child_at AS at
    FROM gate_staffed_experiment_v1 m JOIN active_card_launches_v1 l ON l.local_id = m.attempt_key
    WHERE m.recordedAt IS NULL AND l.child_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM active_card_operator_close_v1 c WHERE c.local_id = l.local_id AND c.state = 'closed') ORDER BY m.rowid LIMIT 200`);
  const recoverStaffedEvents = () => {
    try { for (const { key, childId, at } of staffedChildren.all()) staffedSuccess(key, childId, at); }
    catch { bb.log.warn("Could not recover staffed experiment events"); }
  };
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
  const removeTokenArm = db.prepare("DELETE FROM gate_token_arms WHERE digest = ?");
  const revoke = db.transaction((token: string) => {
    const digest = hash(token);
    proofs.revoke(digest);
    removeToken.run(digest);
    removeTokenArm.run(digest);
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
    remember.run(thread);
    db.prepare("INSERT OR IGNORE INTO gate_admission_arms SELECT ?, arm FROM gate_token_arms WHERE digest = ?").run(thread, digest);
    removeTokenArm.run(digest);
    return true;
  });
  db.exec("CREATE INDEX IF NOT EXISTS gate_tokens_expires ON tokens(expires)");
  const expiryBatch = "SELECT digest FROM tokens WHERE expires <= ? ORDER BY expires, digest LIMIT ?";
  const expireTokenArms = db.prepare(`DELETE FROM gate_token_arms WHERE digest IN (${expiryBatch})`);
  const expireTokenProofs = db.prepare(`DELETE FROM card_admission_proofs_v1 WHERE digest IN (${expiryBatch})`);
  const expireTokenRows = db.prepare(`DELETE FROM tokens WHERE digest IN (${expiryBatch})`);
  const expireTokens = db.transaction((now: number, limit: number) => {
    expireTokenArms.run(now, limit);
    expireTokenProofs.run(now, limit);
    return expireTokenRows.run(now, limit).changes;
  });
  const insertToken = db.transaction((digest: string, project: string, parent: string, brief: string, expiresAt: number, experiment?: ExperimentAssignment, activeCardAttemptId?: string, verifiedCardAdmission = false) => {
    const now = Date.now(), briefDigest = hash(brief);
    expireTokens(now, -1);
    proofs.removeOrphans();
    db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(digest, project, parent, briefDigest, expiresAt);
    if (activeCardAttemptId) ledger.linkToken(activeCardAttemptId, digest);
    if (verifiedCardAdmission) {
      if (!activeCardAttemptId) throw cardAdmissionRequired();
      proofs.issue(digest, project, parent, briefDigest, activeCardAttemptId);
    }
    if (experiment) db.prepare("INSERT INTO gate_token_arms VALUES (?, ?)").run(digest, experiment.arm);
  });
  const mint = async ({ projectId, parentThreadId, brief, experiment, activeCardAttemptId, verifiedCardAdmission }: {
    projectId: string; parentThreadId: string; brief: string; experiment?: ExperimentAssignment; activeCardAttemptId?: string; verifiedCardAdmission?: boolean;
  }, verifySource?: () => Promise<void>) => {
    const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
    if (parent.projectId !== projectId) throw new Error("Use a parent thread in the requested project, or change projectId to match the parent");
    if (verifySource) await verifySource();
    const token = randomBytes(32).toString("hex"), expiresAt = Date.now() + policy(projectId).ttl;
    insertToken(hash(token), projectId, parentThreadId, brief, expiresAt, experiment, activeCardAttemptId, verifiedCardAdmission);
    const lines = brief.split("\n");
    lines.splice(1, 0, `agent-admission v1 token=${token}`);
    return { token, expiresAt, prompt: lines.join("\n") };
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
  const requireCatalogModel = async (projectId: string, target: string) => {
    const { providerId, model } = splitTarget(target);
    const unverified = (reason: string) => new Error(`Cannot verify ${providerId}'s model list on the bb server (${reason}). Check bb provider models ${providerId}, then retry.`);
    const catalog = await bb.sdk.providers.models({ providerId, projectId })
      .catch((error: unknown) => { throw unverified(error instanceof Error ? error.message : String(error)); });
    if (catalog.modelLoadError) throw unverified(catalog.modelLoadError.detail ?? catalog.modelLoadError.code);
    if (!catalog.models.length) throw unverified("empty list");
    if (!catalog.models.some(entry => entry.id === model)) throw new Error(`${model} is not in ${providerId}'s model list. Run bb provider models ${providerId} and use a listed ID.`);
  };
  let catalogManager = (await settings.get()).catalogManagerThreadId;
  const profiles = createProfiles(bb, db, () => catalogManager);
  settings.onChange(next => {
    profiles.recordHostManagerChange(catalogManager, next.catalogManagerThreadId);
    catalogManager = next.catalogManagerThreadId;
  });
  const writeProject = async (projectId: string, update: WritableProjectValues | ((current: ProjectValues) => WritableProjectValues)) => {
    await requireProject(projectId);
    const write = writes.then(async () => {
      const values = typeof update === "function" ? update(view(projectId)) : update;
      if (values.modelTiers) {
        const current = policy(projectId).modelTiers;
        for (const [tier, target] of Object.entries(modelTiers.parse(values.modelTiers))) {
          if (current[tier] !== target) await requireCatalogModel(projectId, target);
        }
      }
      const next = { ...config };
      for (const [key, value] of Object.entries(values)) {
        next[`${key === "ttlMinutes" ? "ttl" : key}_${projectId}`] = key === "modelTiers" ? JSON.stringify(value) : value as string | number | boolean;
      }
      await bb.storage.kv.set("project-settings-v1", next);
      config = next;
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
      const tier = parsed.key.slice("modelTiers.".length), value = parsed.value as string;
      const values = await writeProject(parsed.projectId, ({ modelTiers: { [tier]: _, ...rest } }) => ({ modelTiers: value ? { ...rest, [tier]: value } : rest }));
      return { modelTiers: values.modelTiers };
    }
    const { projectId, key, value } = parsed as z.infer<typeof configSetInput> & { key: Exclude<keyof WritableProjectValues, "modelTiers"> };
    const values = await writeProject(projectId, { [key]: value });
    return { [key]: values[key] };
  };
  const usesWorkBoardBuilder = (projectId: string) => {
    const rules = policy(projectId);
    return rules.method === "script" && rules.script === workBoardBuilderPath;
  };
  const notices = createBuilderOwnerNotices(bb, db, (projectId, plugin) => {
    const { owners } = readWorkBoardBuilderConfig(projectId);
    return Object.hasOwn(owners, plugin) ? owners[plugin] : undefined;
  });
  notices.start();
  const start = createStart(bb, mint, policy, revoke, metrics, enrollment.resolve, async () => (await settings.get()).paceThreshold, ledger, notices);
  registerWorkBoardOwnerTool(bb, (project, actor) => [...profiles.managerTools(project, actor),
    ...(/^proj_[a-z0-9]+$/.test(project) ? ["spawn_gate_strength_write"] : [])], usesWorkBoardBuilder, notices);
  // A prior activation can have persisted admission without claiming dispatch.
  // This compare-and-set fences that attempt even if another process is still preparing it.
  for (const row of ledger.preDispatch()) ledger.transition(row.localId, row.phase, "no_start");
  let staffingV2Enabled = (await settings.get()).staffingV2Enabled;
  settings.onChange(next => { staffingV2Enabled = next.staffingV2Enabled; });
  const staffing = createStaffing(bb, db, async (binding, hooks, signal) => {
    if (!policy(binding.projectId).enabled) throw new StaffingRefusal("unsupported", "Spawn Gate is not enabled for the staffing project.");
    await start({ projectId: binding.projectId, parentThreadId: binding.parentThreadId, args: [] }, signal, true, {
      binding, hooks, selected: staffingSelection(binding, profiles),
    });
  }, attemptId => {
    const row = ledger.get(`staffing:${attemptId}`);
    return !!row && !row.childId && (row.phase === "no_start" || row.phase === "released");
  }, () => !staffingV2Enabled);
  const oldStaffingOutstanding = db.prepare(`SELECT 1 FROM staffing_receipts_v1
    WHERE phase IN ('checking', 'admission') OR json_extract(outcome, '$.status') = 'unknown'
      OR (json_extract(outcome, '$.status') = 'started' AND json_extract(outcome, '$.attachment') <> 'confirmed')
      OR EXISTS (SELECT 1 FROM active_card_launches_v1
        WHERE local_id = 'staffing:' || staffing_receipts_v1.attempt_id
          AND reservation_id IS NOT NULL AND phase NOT IN ('released', 'attached'))
    LIMIT 1`);
  const strengthCatalog = createStrengthCatalog(db);
  const writeStrength = (input: z.infer<typeof strengthWrite>, actor: string) => {
    const { projectId, strength, providerId, familyKey, expectedRevision } = input;
    assertNoSecretsInValue(familyKey, "model family");
    return strengthCatalog.write(projectId ?? "", { strength, providerId }, familyKey, expectedRevision, actor);
  };
  bb.agents.registerTool({
    name: "spawn_gate_strength_write",
    description: "Save or remove one strength-table cell as the current linked Work Board project manager.",
    parameters: strengthWrite.extend({ projectId: z.string().min(1) }),
    async execute(input, ctx) {
      if (!ctx.threadId || ctx.projectId !== input.projectId) throw new Error("Use this tool from the target BB project.");
      const manager = await readCatalogProjectManager(bb.sdk, input.projectId, ctx.signal);
      if (manager.id !== ctx.threadId) throw new Error("Only the current Work Board manager can write this project's strength table.");
      ctx.signal.throwIfAborted();
      return JSON.stringify(writeStrength(input, ctx.threadId));
    },
  });
  const familyNotices = createFamilyNotices(bb, db);
  familyNotices.start();
  const quotaHoldNotices = createQuotaHoldNotices(bb, db);
  quotaHoldNotices.start();
  async function staffingRules(projectId: string, signal: AbortSignal) {
    const rules = policy(projectId);
    if (!rules.enabled || rules.method === "instruction") throw new Error("Staffing builder is not enabled.");
    if (rules.method === "script") return { rules, cardRules: undefined, sourceCommit: null };
    const source = await resolveSource(projectId, { signal, sync: true });
    if (!source || !rules.templateFile) throw new Error("Card template source is unavailable.");
    const template = await readProcessInstructions(source, rules.templateFile, signal, "templateFile");
    return { rules, cardRules: parseTemplate(template, rules.templateFile).rules, sourceCommit: source.commit };
  }
  async function staffingRoute(projectId: string, machine: string, signal: AbortSignal,
    parentThreadId?: string, environmentId?: string) {
    const host = machine ? await resolveMachine(bb.sdk, machine, signal) : undefined;
    const project = await bb.sdk.projects.get({ projectId });
    const parent = parentThreadId ? await bb.sdk.threads.get({ threadId: parentThreadId }) : undefined;
    if (parent && (parent.projectId !== projectId || parent.archivedAt != null || parent.deletedAt != null)) {
      throw new StaffingV2Refusal("stale_claim", "The bound staffing parent is unavailable.");
    }
    const environment = environmentId ?? parent?.environmentId;
    const current = environment ? await bb.sdk.environments.get({ environmentId: environment }) : undefined;
    if (environmentId && host && current?.hostId !== host.id) {
      throw new StaffingV2Refusal("invalid_selection", "The existing environment conflicts with the configured host.");
    }
    const hostId = host?.id ?? current?.hostId ?? project.sources?.find(item => item.isDefault)?.hostId;
    if (!hostId) throw new StaffingV2Hold("capacity_unavailable", "The launch host could not be verified.");
    return { projectId, hostId, environmentId };
  }
  async function v2Catalog(projectId: string, signal: AbortSignal) {
    const snapshot = strengthCatalog.snapshot(projectId);
    const empty = { projectId, revision: snapshot.revision, choices: [] };
    if (!snapshot.rows.length) return { ...empty, state: "empty" as const };
    try {
      const { rules, cardRules, sourceCommit } = await staffingRules(projectId, signal);
      const revision = hash(JSON.stringify([snapshot.revision, rules.modelTiers, sourceCommit]));
      const route = await staffingRoute(projectId, rules.machine, signal);
      const reads: ModelReads = new Map();
      const choices = await Promise.all((["executor", "designer", "qa"] as const).flatMap(role =>
        strength.options.map(async strength => {
          const samples = await Promise.all(requestedEffort.options.map(async effort => ({
            effort, ...await discoverPair(bb.sdk, snapshot.rows, rules.modelTiers, cardRules, role, { strength, effort }, route, signal, reads),
          })));
          return { role, strength, efforts: samples.filter(sample => sample.candidates.length).map(sample => sample.effort),
            unavailable: samples.some(sample => sample.unavailable) };
        })));
      const usable = choices.filter(choice => choice.efforts.length).map(({ unavailable: _, ...choice }) => choice);
      return { projectId, revision, choices: usable,
        state: usable.length ? "ready" as const : "unavailable" as const };
    } catch { return { ...empty, state: "unavailable" as const }; }
  }
  const v2 = createStaffingV2(bb, db, async (binding, hooks, signal) => {
    assertNoSecretsInValue(binding.builderInputs, "staffed builder inputs");
    assertNoSecretsInValue(binding.aboveDefaultReason, "above-default reason");
    if (binding.kind === "emergency") assertNoSecretsInValue(binding.reason, "emergency reason");
    const { projectId, parentThreadId, role, attemptId, selection } = binding;
    const unavailable = (message: string): never => {
      metrics.recordSelection({ projectId, parentThreadId, attemptId, sourceCommit: null, card: null,
        operation: "start", state: "held", reasonCode: "catalog_unavailable", selected: null,
        evidenceAt: Date.now(), candidates: [] });
      throw new StaffingV2Hold("catalog_unavailable", message);
    };
    if (oldStaffingOutstanding.get() || profiles.snapshot(projectId).profiles.length) {
      unavailable("Outstanding v1 attempts and the legacy profile catalog must be reconciled before v2 dispatch.");
    }
    const { rules, cardRules, sourceCommit } = await staffingRules(projectId, signal)
      .catch(() => unavailable("The staffing builder policy could not be verified."));
    const environment = binding.builderInputs.environment;
    const route = await staffingRoute(projectId, rules.machine, signal, parentThreadId,
      environment?.kind === "existing" ? environment.environmentId : undefined);
    let primary: { providerId: string; modelId: string; effort: string }, tier: string;
    let familyKey: string | null = null, catalogRevision: string | null = null, device: string | undefined;
    let selectionReason: string;
    let beforeReserve: (() => Promise<void>) | undefined;
    if ("kind" in selection && selection.kind === "explicit") {
      const { providerId, modelId, effort } = selection;
      primary = { providerId, modelId, effort };
      const explicitTier = staffingTier(primary, rules.modelTiers);
      if (!explicitTier) throw new StaffingV2Refusal("invalid_selection", "The explicit tuple does not map to a unique policy tier.");
      tier = explicitTier;
      selectionReason = "Verified explicit emergency tuple.";
    } else {
      const snapshot = strengthCatalog.snapshot(projectId);
      catalogRevision = hash(JSON.stringify([snapshot.revision, rules.modelTiers, sourceCommit]));
      const event = { projectId, parentThreadId, card: null, sourceCommit, attemptId, operation: "start" as const };
      const hold = (reasonCode: z.infer<typeof import("./staffing-v2-wire").heldCodesV2>, message: string): never => {
        metrics.recordSelection({ ...event, state: "held", reasonCode, selected: null, evidenceAt: Date.now(), candidates: [] });
        throw new StaffingV2Hold(reasonCode, message);
      };
      if (!snapshot.rows.length) hold("catalog_empty", "The strength catalog is empty.");
      const found = await discoverPair(bb.sdk, snapshot.rows, rules.modelTiers, cardRules, role, selection, route, signal);
      if (!found.candidates.length) hold(found.unavailable ? "catalog_unavailable" : "no_eligible_selection",
        "No compatible model and effort could be verified for the agreed pair.");
      const decision = await choosePair(bb, route, found.candidates, signal);
      const evidence = { ...event, candidates: decision.evidence, evidenceAt: decision.evidenceAt };
      if (decision.state === "held") {
        metrics.recordSelection({ ...evidence, state: "held", reasonCode: decision.reasonCode, selected: null });
        throw new StaffingV2Hold(decision.reasonCode, "No provider has verified quota room or a free local-model slot.");
      }
      const winner = decision.candidate;
      if (winner.aboveDefault && !binding.aboveDefaultReason) {
        metrics.recordSelection({ ...evidence, state: "held", reasonCode: "above_default_reason_required", selected: null });
        throw new StaffingV2Hold("above_default_reason_required", "Add an above-default reason to the settled role decision.");
      }
      primary = { providerId: winner.providerId, modelId: winner.modelId, effort: winner.effort };
      tier = winner.tier;
      familyKey = winner.familyKey;
      device = winner.device;
      selectionReason = decision.reasonCode === "local_ready" ? "Verified free local-model slot." : "Highest verified quota room.";
      beforeReserve = async () => {
        const fresh = await selectCandidate(bb, [winner], signal);
        if (fresh.state === "selected") return;
        metrics.recordSelection({ ...event, state: "held", reasonCode: fresh.reasonCode, selected: null,
          evidenceAt: fresh.evidenceAt, candidates: fresh.evidence });
        throw new StaffingV2Hold(fresh.reasonCode, "The selected provider lost verified quota room or local capacity before admission.");
      };
      metrics.recordSelection({ ...evidence, state: "selected", reasonCode: decision.reasonCode,
        selected: { providerId: primary.providerId, modelId: primary.modelId, hostId: route.hostId, device: winner.device ?? null } });
    }
    await start({ projectId, parentThreadId, args: [] }, signal, true, {
      protocol: 2, binding, tier, expectedHostId: route.hostId,
      selected: { primary, equivalents: [], revision: catalogRevision ?? "explicit" },
      sourceCommit: sourceCommit ?? undefined, beforeReserve,
      hooks: {
        async beforeAdmission(result, placement) {
          if (!staffingV2Enabled || oldStaffingOutstanding.get() || profiles.snapshot(projectId).profiles.length) {
            throw new StaffingV2Refusal("unsupported", "Staffing activation or legacy drain changed during launch preparation.");
          }
          if (catalogRevision && hash(JSON.stringify([strengthCatalog.snapshot(projectId).revision,
            policy(projectId).modelTiers, sourceCommit])) !== catalogRevision) {
            throw new StaffingV2Refusal("stale_claim", "Strength policy changed during launch preparation.");
          }
          return hooks.beforeAdmission({ actual: { ...result.actual, familyKey }, catalogRevision, selectionReason,
            ...(familyKey && "strength" in selection ? { familyResolution: { projectId, strength: selection.strength,
              familyKey, device, providerId: primary.providerId, modelId: primary.modelId } } : {}),
            expectedHostId: placement?.hostId, expectedEnvironmentId: placement?.environmentId });
        },
        child(threadId, placement) {
          hooks.child({ threadId, hostId: placement?.hostId ?? null, environmentId: placement?.environmentId ?? null });
        },
        attached(confirmed) { hooks.attached(confirmed ? "confirmed" : "unconfirmed"); },
      },
    });
  }, quotaHoldNotices, () => staffingV2Enabled, attemptId => {
    const row = ledger.get(`staffing-v2:${attemptId}`);
    return !!row && !row.childId && row.phase === "released";
  }, familyNotices.note,
    (binding, reasonCode) => metrics.recordSelection({ projectId: binding.projectId, parentThreadId: binding.parentThreadId,
      card: null, sourceCommit: null, attemptId: binding.attemptId, operation: "start",
      state: "held", reasonCode, selected: null, evidenceAt: Date.now(), candidates: [] }),
    attemptId => {
      const row = ledger.get(`staffing-v2:${attemptId}`);
      return !!row && row.phase !== "released" &&
        (row.reservationId !== null || ["dispatching", "unknown", "child_confirmed", "attached"].includes(row.phase));
    });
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
    recoverStaffedEvents();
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
  registerGateCli(bb, { start, report: metrics.report, configGet, configSet, readInstructions, profileSettings: profiles.settings });
  bb.rpc.register(rpcContract, {
    async "settings.read"() {
      return { projects: (await bb.sdk.projects.list()).map(project => ({ id: project.id, name: project.name, values: view(project.id) })) };
    },
    "settings.write": ({ projectId, values }) => writeProject(projectId, values),
    "config.get": configGet,
    "config.set": configSet,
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
      if (error instanceof StartRefusal && (error.reasonCode === "quota_unavailable" || isCardParentRefusal(error) || isCardAdmissionRefusal(error) || isWorkBoardBuilderRefusal(error))) {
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
    "profiles.list.v1": (input, context) => profiles.list(input, context.experimental_signal),
    "profiles.settings.read": profiles.settings,
    "profiles.settings.write": (input, context) => {
      if (context.experimental_caller.kind !== "client") throw Object.assign(new Error("Use Spawn Gate settings."), { code: "forbidden" });
      return profiles.writeFromSettings(input, context.experimental_signal);
    },
    "staffing.start.v1": (input, context) => staffing.start("automatic", input, context),
    "staffing.emergency.start.v1": (input, context) => staffing.start("emergency", input, context),
    "staffing.outcome.v1": staffing.outcome,
    async "strength.settings.read"({ projectId }) {
      if (projectId) await requireProject(projectId);
      return strengthCatalog.snapshot(projectId ?? "");
    },
    async "strength.settings.write"(input, context) {
      if (context.experimental_caller.kind !== "client") throw Object.assign(new Error("Use Spawn Gate settings."), { code: "forbidden" });
      if (input.projectId) await requireProject(input.projectId);
      return writeStrength(input, "settings UI (identity unverified)");
    },
    "staffing.capabilities.v2": (_input, context) => {
      requireStaffingPeer(context);
      return { protocol: 2 as const, methods: [...staffMethodsV2] };
    },
    "staffing.catalog.v2": ({ projectId }, context) => {
      requireStaffingPeer(context);
      return v2Catalog(projectId, context.experimental_signal);
    },
    "staffing.start.v2": (input, context) => v2.start("automatic", input, context),
    "staffing.emergency.start.v2": (input, context) => v2.start("emergency", input, context),
    "staffing.outcome.v2": v2.outcome,
    report: metrics.report,
  }, { experimental_discoverable: true });
  // The host decides within 10 seconds and refuses the start when a hook is late, so this handler reads only
  // local state: its saved policy check, its own database and, for a thread with history, the host's local
  // event log within a short limit. It never reads the process source, Git or a provider.
  // The two failures are told apart by stable codes only; the SDK's error text is never copied.
  const startedBefore = async (threadId: string): Promise<"started" | "none" | "history_timeout" | "history_unavailable"> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 1_000);
    try {
      const events = await Promise.race([
        bb.sdk.threads.events.list({ threadId, types: ["thread/started"], limit: "1", signal: controller.signal }),
        new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
      ]);
      return events.length > 0 ? "started" : "none";
    } catch { return timedOut ? "history_timeout" : "history_unavailable"; } finally { clearTimeout(timer); }
  };
  const historyRefusals = {
    history_timeout: "The thread's history did not answer within one second.",
    history_unavailable: "The thread's history could not be read.",
  } as const;
  bb.experimental_hooks.on("message.dispatch", async (ctx: MessageDispatchHookContext) => {
    const rules = policy(ctx.project.id);
    if (!rules.enabled || admitted.get(ctx.thread.id)) return { action: "proceed" };
    // Core labels agent CLI starts as user/no-sender; only non-CLI human windows are exempt, and before any history read.
    if (ctx.initiator === "user" && ctx.senderThreadId === null && ctx.parentThreadId === null && ctx.origin !== "cli" && ctx.origin !== "mixed") {
      remember.run(ctx.thread.id);
      return { action: "proceed" };
    }
    // A pending thread's first start-turn is a new session. The host also starts turns on idle existing
    // threads, so the attempt alone does not say which one this is.
    const firstDispatch = ctx.thread.status === "pending" && ctx.attempt === "start-turn";
    if (!firstDispatch) {
      // Existing provider sessions predate this gate; rejected starts have no thread/started event.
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
    const refusal = Object.keys(rules.modelTiers).length
      ? modelRefusal(rules.modelTiers, ctx.requestedExecution.providerId, ctx.requestedExecution.model) : null;
    if (refusal) {
      metrics.record(ctx.project.id, "dispatch", refusal.reasonCode, { parentThreadId: ctx.parentThreadId });
      return { action: "reject", message: `Spawn Gate: ${refusal.message}` };
    }
    const lines = ctx.input.text.split("\n"), parent = ctx.parentThreadId, token = admission.exec(lines[1] ?? "")?.[1];
    const hasMarker = lines[1]?.startsWith("agent-admission ");
    lines.splice(1, 1);
    if (parent && token) {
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
      const result = consume(token, ctx.project.id, parent, lines.join("\n"), ctx.thread.id, required);
      if (result === true) return { action: "proceed" };
      if (result === "unverified_card") {
        const error = cardAdmissionRequired();
        metrics.record(ctx.project.id, "dispatch", error.reasonCode, { parentThreadId: parent });
        return { action: "reject", message: `Spawn Gate (${error.reasonCode}): ${error.message}` };
      }
    }
    metrics.record(ctx.project.id, "dispatch", hasMarker ? "invalid_admission" : "missing_admission", { parentThreadId: ctx.parentThreadId });
    bb.log.info(`Rejected start ${ctx.thread.id} in ${ctx.project.id} (${ctx.thread.providerId}, ${ctx.initiator})`);
    const problem = !parent ? "Choose a parent thread in this project." : hasMarker
      ? "Admission is invalid for this start. Obtain a fresh admission for this project, parent and exact brief."
      : "This start needs a fresh admission.";
    return { action: "reject", message: `Spawn Gate: ${problem} ${launchInstructions(rules, ctx.project.id, parent)}` };
  });
}
