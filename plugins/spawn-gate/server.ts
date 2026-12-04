import { createHash, randomBytes } from "node:crypto";
import { defineRpcContract, type BbPluginApi, type MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { invalidBranch, isBuilderBranch } from "./branch";
import { roleName } from "./card";
import type { ExperimentAssignment } from "./experiment";
import { registerGateCli } from "./cli";
import { createMetrics, reportContract } from "./metrics";
import { defaultPaceThreshold } from "./pace";
import { createProcessSourceResolver, isProcessPath, type ProcessSource } from "./process-source";
import { invalidRemote, isBuilderRemote } from "./remote";
import { briefInput, createStart, machineSetting, readProcessInstructions, startInput, startOutput, startV2, startV2Output } from "./start";
import { modelRefusal, modelTiers, splitTarget, tierTarget, type ModelTiers } from "./tiers";
import { registerWorkBoardOwnerTool } from "./work-board-owners";
import { createProfiles, profileListInput, profileListOutput, profileSettingsOutput, profileWriteInput, profileWriteOutput } from "./profiles";
import { attemptInput, createStaffing, staffingOutcomeOutput, staffingStartOutput, StaffingRefusal } from "./staffing";
import { staffingSelection } from "./staffed-launch";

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
const configGetInput = z.object({ projectId: z.string(), key: projectValues.keyof().optional() }).strict();
const fieldInput = <K extends keyof ProjectValues>(key: K) =>
  z.object({ projectId: z.string(), key: z.literal(key), value: projectValues.shape[key] }).strict();
const configSetInput = z.union([z.discriminatedUnion("key", [
  fieldInput("enabled"), fieldInput("method"), fieldInput("instruction"), fieldInput("script"),
  fieldInput("instructionFile"), fieldInput("templateFile"), fieldInput("planPartExperimentRole"),
  fieldInput("remote"), fieldInput("branch"), fieldInput("machine"), fieldInput("ttlMinutes"),
  z.object({ projectId: z.string(), key: z.literal("catalogManagerThreadId"), value: z.string().regex(/^(?:thr_[a-z0-9]+)?$/) }).strict(),
]), z.object({
  projectId: z.string(), key: z.string().regex(/^modelTiers\.[a-z][a-z0-9-]{0,31}$/, "Use modelTiers.<tier>, for example modelTiers.example"),
  value: z.union([tierTarget, z.literal("")]),
}).strict()]);
export const rpcContract = defineRpcContract({
  "settings.read": { experimental_description: "Legacy settings read for all projects. To read one field, call config.get with projectId and key.", input: z.null(), output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), values: projectValues })) }) },
  "settings.write": { experimental_description: "Legacy partial settings write for one project. For one field, call config.set with projectId, key and value.", input: z.object({ projectId: z.string(), values: projectValues.partial() }).strict(), output: projectValues },
  "config.get": { experimental_description: 'Read a project setting, e.g. {"projectId":"proj_example","key":"enabled"}. Omit key to read all fields for that project.', input: configGetInput, output: projectValues.partial() },
  "config.set": { experimental_description: 'Change one project setting, e.g. {"projectId":"proj_example","key":"ttlMinutes","value":15}. Set or remove one model tier with {"projectId":"proj_example","key":"modelTiers.example","value":"codex/model-example"} or value "".', input: configSetInput, output: projectValues.partial() },
  start: { experimental_description: 'Run the project builder in Script mode, or build the launch from a card in Card mode. Set dryRun explicitly to validate without minting or launching, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","args":[],"dryRun":true}.', input: startInput, output: startOutput },
  "start.v2": { experimental_description: "Run the project builder and return a launch result or a confirmed pre-mint refusal.", input: startInput, output: startV2Output },
  "profiles.list.v1": { input: profileListInput, output: profileListOutput },
  "profiles.settings.read": { input: profileListInput, output: profileSettingsOutput },
  "profiles.settings.write": { input: profileWriteInput, output: profileWriteOutput },
  "staffing.start.v1": { input: attemptInput, output: staffingStartOutput },
  "staffing.emergency.start.v1": { input: attemptInput, output: staffingStartOutput },
  "staffing.outcome.v1": { input: attemptInput, output: staffingOutcomeOutput },
  ...reportContract,
  mint: {
    experimental_description: 'After following the configured workflow, mint one admission for the same project, parent and exact brief, e.g. {"projectId":"proj_example","parentThreadId":"thr_example","brief":"Review the proposed change."}. Submit the returned prompt verbatim once. In Script and Card mode, start handles minting.',
    input: z.object({ projectId: z.string().regex(/^proj_[a-z0-9]+$/), parentThreadId: z.string().regex(/^thr_[a-z0-9]+$/), brief: briefInput }).strict(),
    output: z.object({ token: z.string(), expiresAt: z.number(), prompt: z.string() }).strict(),
  },
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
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
  const admitted = db.prepare("SELECT 1 FROM admissions WHERE thread = ?");
  const remember = db.prepare("INSERT OR IGNORE INTO admissions VALUES (?)");
  const removeToken = db.prepare("DELETE FROM tokens WHERE digest = ?");
  const removeTokenArm = db.prepare("DELETE FROM gate_token_arms WHERE digest = ?");
  const revoke = db.transaction((token: string) => {
    const digest = hash(token);
    removeToken.run(digest);
    removeTokenArm.run(digest);
  });
  const consume = db.transaction((token: string, project: string, parent: string, brief: string, thread: string) => {
    const digest = hash(token);
    const result = db.prepare("DELETE FROM tokens WHERE digest = ? AND project = ? AND parent = ? AND brief = ? AND expires > ?")
      .run(digest, project, parent, hash(brief), Date.now());
    if (!result.changes) return false;
    remember.run(thread);
    db.prepare("INSERT OR IGNORE INTO gate_admission_arms SELECT ?, arm FROM gate_token_arms WHERE digest = ?").run(thread, digest);
    removeTokenArm.run(digest);
    return true;
  });
  const insertToken = db.transaction((digest: string, project: string, parent: string, brief: string, expiresAt: number, experiment?: ExperimentAssignment) => {
    const now = Date.now();
    db.prepare("DELETE FROM gate_token_arms WHERE digest IN (SELECT digest FROM tokens WHERE expires <= ?)").run(now);
    db.prepare("DELETE FROM tokens WHERE expires <= ?").run(now);
    db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)").run(digest, project, parent, hash(brief), expiresAt);
    if (experiment) db.prepare("INSERT INTO gate_token_arms VALUES (?, ?)").run(digest, experiment.arm);
  });
  const mint = async ({ projectId, parentThreadId, brief, experiment }: {
    projectId: string; parentThreadId: string; brief: string; experiment?: ExperimentAssignment;
  }, verifySource?: () => Promise<void>) => {
    const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
    if (parent.projectId !== projectId) throw new Error("Use a parent thread in the requested project, or change projectId to match the parent");
    if (verifySource) await verifySource();
    const token = randomBytes(32).toString("hex"), expiresAt = Date.now() + policy(projectId).ttl;
    insertToken(hash(token), projectId, parentThreadId, brief, expiresAt, experiment);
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
  const profiles = createProfiles(bb, db, {
    host: () => catalogManager,
    project: projectId => policy(projectId).catalogManagerThreadId ?? "",
  });
  settings.onChange(next => {
    profiles.recordManagerChange("", catalogManager, next.catalogManagerThreadId);
    catalogManager = next.catalogManagerThreadId;
  });
  const writeProject = async (projectId: string, update: Partial<ProjectValues> | ((current: ProjectValues) => Partial<ProjectValues>)) => {
    await requireProject(projectId);
    const write = writes.then(async () => {
      const currentManager = policy(projectId).catalogManagerThreadId ?? "";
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
      profiles.recordManagerChange(projectId, currentManager, policy(projectId).catalogManagerThreadId ?? "");
      return view(projectId);
    });
    writes = write.then(() => {}, () => {});
    return write;
  };
  const configGet = async (input: unknown) => {
    const { projectId, key } = configGetInput.parse(input);
    await requireProject(projectId);
    const values = view(projectId);
    return key ? { [key]: values[key] } : values;
  };
  const configSet = async (input: unknown) => {
    const parsed = configSetInput.parse(input);
    if (parsed.key.startsWith("modelTiers.")) {
      const tier = parsed.key.slice("modelTiers.".length), value = parsed.value as string;
      const values = await writeProject(parsed.projectId, ({ modelTiers: { [tier]: _, ...rest } }) => ({ modelTiers: value ? { ...rest, [tier]: value } : rest }));
      return { modelTiers: values.modelTiers };
    }
    const { projectId, key, value } = parsed as z.infer<typeof configSetInput> & { key: Exclude<keyof ProjectValues, "modelTiers"> };
    const values = await writeProject(projectId, { [key]: value });
    return { [key]: values[key] };
  };
  const start = createStart(bb, mint, policy, revoke, metrics.record, resolveSource, async () => (await settings.get()).paceThreshold);
  registerWorkBoardOwnerTool(bb, profiles.managerTools);
  const staffing = createStaffing(bb, db, async (binding, hooks, signal) => {
    if (!policy(binding.projectId).enabled) throw new StaffingRefusal("unsupported", "Spawn Gate is not enabled for the staffing project.");
    await start({ projectId: binding.projectId, parentThreadId: binding.parentThreadId, args: [] }, signal, true, {
      binding, hooks, selected: staffingSelection(binding, profiles),
    });
  });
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
      const source = await resolveSource(input.projectId, { signal: context.experimental_signal, sync: true });
      if (rules.method === "instruction") await instructionText(rules, source, context.experimental_signal);
    }),
    start: (input, context) => start(input, context.experimental_signal),
    "start.v2": (input, context) => startV2(start, input, context.experimental_signal),
    "profiles.list.v1": (input, context) => profiles.list(input, context.experimental_signal),
    "profiles.settings.read": profiles.settings,
    "profiles.settings.write": (input, context) => {
      if (context.experimental_caller.kind !== "client") throw Object.assign(new Error("Use Spawn Gate settings."), { code: "forbidden" });
      return profiles.writeFromSettings(input, context.experimental_signal);
    },
    "staffing.start.v1": (input, context) => staffing.start("automatic", input, context),
    "staffing.emergency.start.v1": (input, context) => staffing.start("emergency", input, context),
    "staffing.outcome.v1": staffing.outcome,
    report: metrics.report,
  }, { experimental_discoverable: true });
  bb.experimental_hooks.on("message.dispatch", async (ctx: MessageDispatchHookContext) => {
    const rules = policy(ctx.project.id);
    if (!rules.enabled || admitted.get(ctx.thread.id)) return { action: "proceed" };
    // Existing provider sessions predate this gate; rejected starts have no thread/started event.
    if ((await bb.sdk.threads.events.list({ threadId: ctx.thread.id, types: ["thread/started"], limit: "1" })).length) {
      remember.run(ctx.thread.id);
      return { action: "proceed" };
    }
    // Core labels agent CLI starts as user/no-sender; only non-CLI human windows are exempt.
    if (ctx.initiator === "user" && ctx.senderThreadId === null && ctx.parentThreadId === null && ctx.origin !== "cli" && ctx.origin !== "mixed") {
      remember.run(ctx.thread.id);
      return { action: "proceed" };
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
    if (parent && token && consume(token, ctx.project.id, parent, lines.join("\n"), ctx.thread.id))
      return { action: "proceed" };
    metrics.record(ctx.project.id, "dispatch", hasMarker ? "invalid_admission" : "missing_admission", { parentThreadId: ctx.parentThreadId });
    bb.log.info(`Rejected start ${ctx.thread.id} in ${ctx.project.id} (${ctx.thread.providerId}, ${ctx.initiator})`);
    const problem = !parent ? "Choose a parent thread in this project." : hasMarker
      ? "Admission is invalid for this start. Obtain a fresh admission for this project, parent and exact brief."
      : "This start needs a fresh admission.";
    return { action: "reject", message: `Spawn Gate: ${problem} ${launchInstructions(rules, ctx.project.id, parent)}` };
  });
}
