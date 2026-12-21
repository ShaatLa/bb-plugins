import { createHash, randomUUID } from "node:crypto";
import { admissionUnavailable, createActiveCards } from "./active-cards";
import type { createActiveCardLedger } from "./active-card-ledger";
import { tmpdir } from "node:os";
import { validateTuple } from "./profiles";
import { StaffingRefusal } from "./staffing";
import { StaffingV2Hold } from "./staffing-v2";
import { staffingArgs, staffingTier, type StaffedLaunch } from "./staffed-launch";
import { spawn } from "node:child_process";
import { access, constants, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { invalidBranch, isBuilderBranch } from "./branch";
import { approvedVersion, buildFromCard, parseTemplate, referenceForPart } from "./card";
import { experimentArm, type ExperimentAssignment } from "./experiment";
import type { createMetrics } from "./metrics";
import { assessPace, defaultPaceThreshold, paceReport, providerPolicy, quotaRouting } from "./pace";
import { selectCandidate } from "./selection";
import { cloudFamily, localModelIdentity, localProvider } from "./model-families";
import { placeOnMachine, requireHeavySlots, requireProviderReady, resolveMachine } from "./placement";
import { requireRecapApproval } from "./recap-gate";
import { attachStartedThread, attachmentResult, prepareRoleAttachment } from "./session-roles";
import { readBuilderAuthority } from "./work-board-builder";
import { readCard, readWorkBoard, requireCardParent, requireOpenCard, scriptCardSelectors, showWorkBoardCard, workBoardBuilderPath, WorkBoardReadError, type WorkBoardCard } from "./work-board";
import { cardAdmissionRequired, isCardAdmissionRefusal, isCardParentRefusal, StartRefusal } from "./refusal";
import { invalidRemote, isBuilderRemote } from "./remote";
import { isProcessPath, type ProcessSource, type ResolveProcessSource } from "./process-source";
import { applyTiers, tierName, type ModelTiers } from "./tiers";

const text = z.string().min(1).max(1000);
const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const parentThreadId = z.string().regex(/^thr_[a-z0-9]+$/);
const baseBranch = z.discriminatedUnion("kind", [z.object({ kind: z.literal("named"), name: text }).strict(), z.object({ kind: z.literal("default") }).strict()]);
const environment = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project-default") }).strict(),
  z.object({ type: z.literal("reuse"), environmentId: text }).strict(),
  z.object({ type: z.literal("host"), hostId: text.optional(), workspace: z.discriminatedUnion("type", [
    z.object({ type: z.literal("managed-worktree"), baseBranch }).strict(),
    z.object({ type: z.literal("personal") }).strict(),
    z.object({ type: z.literal("unmanaged"), path: text.refine(isAbsolute, "Workspace path must be absolute") }).strict(),
  ]) }).strict(),
]);
export const briefInput = z.string().max(1_000_000)
  .refine(brief => brief.trim().length > 0, "Supply a nonempty brief, for example: Review the proposed change.")
  .refine(brief => !brief.split("\n").some(line => line.startsWith("agent-admission ")),
    "Remove the agent-admission line and supply the plain task brief.");
export const buildSchema = z.object({
  version: z.literal(1), brief: briefInput, providerPolicy: providerPolicy.optional(), requiresHeavyLease: z.boolean().optional(),
  spawn: z.object({
    parentThreadId, title: text.optional(), providerId: text.optional(), model: text.optional(), tier: tierName.optional(), reasoningLevel: text.optional(), serviceTier: text.optional(),
    permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(), parentNotifications: z.enum(["auto", "stuck", "off"]).optional(), environment: environment.optional(),
  }).strict(),
}).strict();
export type Build = z.infer<typeof buildSchema>;
export const machineSetting = z.string().trim().max(200);
export const startInput = z.object({
  projectId, parentThreadId, args: z.array(z.string().max(100_000)).max(256), dryRun: z.boolean().optional(),
  machine: machineSetting.min(1).optional(), requiresHeavyLease: z.boolean().optional(),
}).strict();
export const startV2Input = startInput.extend({ workBoardLaunchId: z.uuid().optional() });
const resultFields = { projectId, parentThreadId, sourceBranch: z.string().min(1), sourceCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  hostId: text.optional(), experimentArm: experimentArm.optional(), providerPace: paceReport.optional() };
export const startOutput = z.discriminatedUnion("dryRun", [
  z.object({ dryRun: z.literal(true), ...resultFields, build: buildSchema }).strict(),
  z.object({ dryRun: z.literal(false), ...resultFields, threadId: text, attachment: attachmentResult.optional() }).strict(),
]);
export const startV2Output = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("success"), result: startOutput }).strict(),
  z.object({ outcome: z.literal("refused"), reasonCode: z.string(), retryable: z.boolean(), message: z.string() }).strict(),
]);
type Request = z.infer<typeof startV2Input>;

async function executable(name: string, env: NodeJS.ProcessEnv, candidates: (string | undefined)[] = []) {
  for (const candidate of [...candidates, ...(env.PATH ?? "").split(delimiter).filter(isAbsolute).map(dir => join(dir, name))]) {
    if (!candidate || !isAbsolute(candidate)) continue;
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* Try the next installed executable. */ }
  }
  throw new StartRefusal("builder_unavailable", `Cannot resolve ${name} in the bb server environment`);
}

export async function builderEnvironment(env: NodeJS.ProcessEnv = process.env) {
  const cli = await executable("bb", env, [env.BB_CLI, env.BB_CLI_LAUNCHER, env.BB_CLI_DIR ? join(env.BB_CLI_DIR, "bb") : undefined]);
  return { ...env, BB_CLI: cli, PATH: [dirname(cli), env.PATH].filter(Boolean).join(delimiter) };
}

// All paths here belong to this plugin's server-local checkout, never the caller's cwd.
function run(command: string, args: string[], cwd: string, signal: AbortSignal, input = "", env = process.env, diagnostics?: { stderr: string; exitCode?: number | null }): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", bytes = 0;
    const child = spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] });
    const failed = (code: "builder_timeout" | "builder_output_limit", message: string) =>
      diagnostics ? new StartRefusal(code, message) : new Error(message);
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(failed("builder_timeout", `${command} timed out after 60 seconds`)); }, 60_000);
    const collect = (chunk: string, output: boolean) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > 1_048_576) { child.kill("SIGKILL"); reject(failed("builder_output_limit", `${command} output exceeds 1 MiB`)); return; }
      if (output) stdout += chunk;
      else {
        stderr += chunk;
        if (diagnostics) diagnostics.stderr = stderr;
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => collect(chunk, true));
    child.stderr.on("data", chunk => collect(chunk, false));
    child.stdin.on("error", () => {}); // Early builder exit is reported by close, including stderr.
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(diagnostics && error.code === "ENOENT" ? new StartRefusal("builder_unavailable", error.message) : error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (diagnostics) diagnostics.exitCode = code;
      if (code === 0) resolve(stdout);
      else {
        const message = `${command} exited ${code}: ${stderr.slice(-16_000)}`;
        const hint = diagnostics && code ? readBuilderRefusal(stderr.split("\n", 1)[0] ?? "") : undefined;
        reject(diagnostics ? new StartRefusal(hint ? `builder:${hint.reasonCode}` : "builder_error", message, hint !== undefined && "retryable" in hint && hint.retryable === true)
          : new Error(message));
      }
    });
    child.stdin.end(input);
  });
}

const builderRefusal = z.object({ reasonCode: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/) }).strict();
const builderHint = builderRefusal.extend({ retryable: z.unknown().optional() });
function readBuilderRefusal(line: string, schema: typeof builderRefusal | typeof builderHint = builderHint) {
  try {
    const result = schema.safeParse(JSON.parse(line));
    if (result.success) return result.data;
  } catch { /* Plain stderr remains a generic builder error. */ }
}

function builderCard(args: string[]) {
  const separator = args.indexOf("--");
  const named = separator < 0 ? args : args.slice(0, separator);
  for (let index = named.length - 1; index >= 0; index--) {
    const arg = named[index];
    if (arg === "--card" || arg.startsWith("--card=")) {
      const card = arg === "--card" ? named[index + 1] : arg.slice("--card=".length);
      return card && /^[A-Z][A-Z0-9]{0,9}-[0-9]{1,12}$/.test(card) ? card : null;
    }
  }
  return null;
}

export async function processFileExists(source: ProcessSource, path: string, signal: AbortSignal) {
  const entry = await run("git", ["--no-replace-objects", "--literal-pathspecs", "ls-tree", "--full-tree", "--format=%(objectmode) %(objecttype)", source.commit, "--", path], source.clonePath, signal).catch(() => "");
  return /^100(?:644|755) blob\n?$/.test(entry);
}

export async function readProcessInstructions(source: ProcessSource, path: string, signal = new AbortController().signal, field = "instructionFile") {
  if (!isProcessPath(path)) throw new Error(`Set ${field} to a file relative to the Project Instructions clone.`);
  let text: string;
  try {
    const git = (...args: string[]) => run("git", ["--no-replace-objects", "--literal-pathspecs", ...args], source.clonePath, signal);
    const entry = await git("ls-tree", "--full-tree", "--format=%(objectmode) %(objecttype) %(objectname)", source.commit, "--", path);
    const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\n?$/.exec(entry)?.[1];
    if (!blob) throw new Error("Not a regular file");
    text = await git("cat-file", "blob", blob);
  } catch {
    signal.throwIfAborted();
    throw new Error(`Publish ${field} as a regular file on the Project Instructions branch ${source.branch}, then update the process checkout.`);
  }
  if (!text.trim() || text.includes("\u0000") || text.length > 20_000) throw new Error(`Set ${field} to a nonempty text file with at most 20,000 characters.`);
  return text;
}

export function createStart(bb: BbPluginApi, mint: (request: { projectId: string; parentThreadId: string; brief: string; experiment?: ExperimentAssignment; activeCardAttemptId?: string; verifiedCardAdmission?: boolean }) => Promise<{ prompt: string; token: string }>, policy: (id: string) => { method: string; script: string; remote: string; branch: string; machine: string; modelTiers: ModelTiers; templateFile: string; planPartExperimentRole?: string }, revoke: (token: string) => void, { record, recordRoleGrantEvent, recordSelection, assignStaffedExperiment, recordStaffedSuccess, recordStaffedRefusal }: Pick<Awaited<ReturnType<typeof createMetrics>>, "record" | "recordRoleGrantEvent" | "recordSelection">
    & Partial<Pick<Awaited<ReturnType<typeof createMetrics>>, "assignStaffedExperiment" | "recordStaffedSuccess" | "recordStaffedRefusal">>, resolveSource: ResolveProcessSource, paceThreshold = async () => defaultPaceThreshold, ledger?: ReturnType<typeof createActiveCardLedger>) {
  const activeCards = createActiveCards(bb.sdk);
  const controller = new AbortController();
  bb.onDispose(() => controller.abort());
  const queues = new Map<string, Promise<unknown>>();
  return async (raw: Request, signal = controller.signal, structured = false, staffed?: StaffedLaunch) => {
    signal = AbortSignal.any([controller.signal, signal]);
    const request = startV2Input.parse(raw);
    const requestDigest = createHash("sha256").update(JSON.stringify([request, staffed?.binding])).digest("hex");
    const scheduledAttemptId = request.workBoardLaunchId && `scheduled-${request.workBoardLaunchId}`;
    const mode = request.dryRun ? "dry-run" : "start";
    let tracked = false, enteredMint = false, reason = "request_error";
    let sourceCommit: string | null = null;
    let experiment: ExperimentAssignment | undefined;
    // The staffed group lives in its own per-attempt journal; the shared record() below only sees direct launches.
    const staffedKey = staffed && `${staffed.protocol === 2 ? "staffing-v2" : "staffing"}:${staffed.binding.attemptId}`;
    let attemptId: string | undefined;
    const diagnostics: { stderr: string; exitCode?: number | null } = { stderr: "" };
    const operation = async () => {
      signal.throwIfAborted();
      const scheduledReceipt = scheduledAttemptId ? ledger?.get(`schedule:${scheduledAttemptId}`) : undefined;
      if (scheduledReceipt) {
        if (scheduledReceipt.requestDigest !== requestDigest) throw new StartRefusal("attempt_conflict", "This Work Board launch ID has a different binding.");
        if (scheduledReceipt.childId) {
          return { dryRun: false as const, projectId: request.projectId, parentThreadId: request.parentThreadId,
            sourceBranch: scheduledReceipt.sourceBranch, sourceCommit: scheduledReceipt.sourceCommit, threadId: scheduledReceipt.childId };
        }
        if (scheduledReceipt.phase === "released" || scheduledReceipt.phase === "no_start") {
          throw new StartRefusal("project_active_card_launch_not_started", "The earlier attempt was confirmed not to have started.");
        }
        if (scheduledReceipt.phase !== "reserve_pending") {
          throw new StartRefusal("project_active_card_launch_unresolved", "The earlier card start must be reconciled before another launch.", true);
        }
      }
      const selectedPolicy = policy(request.projectId);
      const canonicalBuilder = selectedPolicy.method === "script" && selectedPolicy.script === workBoardBuilderPath;
      const parent = await bb.sdk.threads.get({ threadId: request.parentThreadId }).catch((error: unknown) => {
        signal.throwIfAborted();
        if (canonicalBuilder) throw new StartRefusal("card_parent_role_unverified", "Cannot verify the card parent's authority. Retry when the host is available.");
        if (typeof error === "object" && error !== null && "code" in error && error.code === "not_found" && error instanceof Error) {
          if (!structured) throw error;
          throw new StartRefusal("invalid_parent", error.message);
        }
        throw error;
      });
      if (parent.projectId !== request.projectId) {
        if (canonicalBuilder) throw new StartRefusal("card_parent_role_unverified", "Cannot verify the card parent in the requested project.");
        throw new StartRefusal("invalid_parent", "Use a parent thread in the requested project, or change projectId to match the parent");
      }
      if (staffed && (parent.archivedAt != null || parent.deletedAt != null)) {
        if (canonicalBuilder) throw new StartRefusal("card_parent_role_unverified", "The card parent is unavailable.");
        throw new StartRefusal("invalid_parent", "The staffing parent is unavailable.");
      }
      tracked = true;
      const rules = selectedPolicy;
      if (rules.method !== "script" && rules.method !== "card") throw new StartRefusal("wrong_mode", "start requires Script or Card mode. In Instruction mode, follow the configured instructions and call the spawn-gate mint RPC");
      const machineTarget = request.machine ?? rules.machine;
      reason = "host_error";
      const host = machineTarget ? await resolveMachine(bb.sdk, machineTarget, signal) : undefined;
      if (host && request.requiresHeavyLease) await requireHeavySlots(bb.sdk, host, signal);
      reason = "checkout_error";
      const project = await bb.sdk.projects.get({ projectId: request.projectId });
      const source = await resolveSource(request.projectId, { signal, sync: true });
      if (staffed?.protocol === 2 && staffed.sourceCommit && source?.commit !== staffed.sourceCommit) {
        throw new StaffingRefusal("stale_claim", "The staffing template changed during launch preparation.");
      }
      let attachment: Awaited<ReturnType<typeof prepareRoleAttachment>>;
      let cardScope: { taskId: string; workBoardProjectId: string; bbProjectId: string; role: string; cardKey: string } | undefined;
      let refreshCard: ((readSignal?: AbortSignal) => Promise<void>) | undefined;
      const checkClaimCard = (card: WorkBoardCard) => {
        if (!staffed) return;
        if (card.task.id !== staffed.binding.taskId) throw new StaffingRefusal("stale_claim", "Work Board returned a different task.");
        const part = staffed.binding.builderInputs.planPart;
        if (part && part.planVersion !== approvedVersion(card.plan)) {
          throw new StaffingRefusal("stale_claim", "The pinned plan is no longer the current approved version.");
        }
      };
      let refreshParentRole: (() => Promise<void>) | undefined;
      let refreshBuilderAuthority: (() => Promise<void>) | undefined;
      const checkCard = async (card: WorkBoardCard, role: string, env: Awaited<ReturnType<typeof builderEnvironment>>, requireParentRole = false) => {
        requireOpenCard(card);
        checkClaimCard(card);
        if (requireParentRole) {
          refreshParentRole = () => requireCardParent(bb.sdk, card, request.projectId, request.parentThreadId, signal);
          await refreshParentRole();
        }
        await requireRecapApproval(bb.sdk, card, role, signal);
        if (ledger) {
          if (!card.task.id || !card.project.id) throw admissionUnavailable();
          cardScope = { taskId: card.task.id, workBoardProjectId: card.project.id, bbProjectId: request.projectId, role, cardKey: card.task.key };
        }
        attachment = await prepareRoleAttachment(bb.sdk, card, role, signal);
        refreshCard = async (readSignal = signal) => {
          const key = card.task.key;
          const latest = readCard(await showWorkBoardCard(env, key, readSignal), key, request.projectId);
          requireOpenCard(latest);
          checkClaimCard(latest);
          if (latest.task.id !== card.task.id || latest.project.id !== card.project.id) {
            throw new StartRefusal("board_unavailable", `${key}: Work Board returned a different card identity. Check the card and retry.`);
          }
        };
      };
      const staffedTier = staffed && (staffed.protocol === 2 ? staffed.tier : staffingTier(staffed.selected.primary, rules.modelTiers));
      const effectiveTiers = staffed?.protocol === 2
        ? { ...rules.modelTiers, [staffed.tier]: `${staffed.selected.primary.providerId}/${staffed.selected.primary.modelId}` }
        : rules.modelTiers;
      const alternateBuilds = new Map<string, { tier: string; card: Awaited<ReturnType<typeof buildFromCard>> }>();
      if (staffed) {
        if (!staffedTier) throw new StaffingRefusal("gate_refused", "The primary profile does not resolve to one eligible project tier.");
        const env = await builderEnvironment();
        const { binding } = staffed;
        const card = readCard(await showWorkBoardCard(env, binding.taskId, signal), binding.taskId, binding.projectId);
        checkClaimCard(card);
        requireOpenCard(card);
        const part = binding.builderInputs.planPart;
        if (rules.method === "script" && part) {
          await referenceForPart({
            showPlanPart: (key, version, selector) => readWorkBoard(env,
              ["plan", "show", key, "--version", String(version), "--section=" + selector, "--json"], signal),
          }, card.task.key, part.planVersion, part.selector);
        }
        request.args = staffingArgs(binding, card.task.key, staffedTier, staffed.selected.primary.effort);
      }
      let sourceBranch: string, build: Build, quotaLimit: number | undefined;
      let missingRoleGrants: Awaited<ReturnType<typeof buildFromCard>>["missingRoleGrants"];
      if (rules.method === "card") {
        if (!source || !rules.templateFile) throw new StartRefusal("invalid_builder_config", "Card mode reads templateFile from the Project Instructions clone. Enable Project Instructions for this project and set templateFile.");
        if (!Object.keys(rules.modelTiers).length) throw new StartRefusal("invalid_builder_config", "Card mode needs model tiers. Set them with bb agent-spawn-gate config set modelTiers.<tier> <providerId>/<modelId>.");
        sourceBranch = source.branch;
        sourceCommit = source.commit;
        reason = "builder_error";
        const env = await builderEnvironment();
        let card: Awaited<ReturnType<typeof buildFromCard>>;
        try {
          const render = (args: string[], primary: boolean) => buildFromCard({
            args, projectId: request.projectId, parentThreadId: request.parentThreadId, tiers: effectiveTiers,
            templateFile: rules.templateFile, processRoot: source.clonePath,
            readTemplate: path => readProcessInstructions(source, path, signal, "templateFile"),
            processFileExists: path => processFileExists(source, path, signal),
            // A failing bb --json command prints its error object on stdout.
            showCard: key => showWorkBoardCard(env, key, signal),
            checkCard: primary ? (card, role, required) => checkCard(card, role, env, required) : undefined,
            showPlanPart: (key, version, part) => readWorkBoard(env, ["plan", "show", key, "--version", String(version), "--section=" + part, "--json"], signal),
            planPartExperimentRole: rules.planPartExperimentRole,
            staffed: staffed ? { brief: staffed.binding.builderInputs.brief, planVersion: staffed.binding.builderInputs.planPart?.planVersion } : undefined,
            onAssignment: assignment => {
              experiment = assignment;
              if (staffedKey && !request.dryRun) {
                const inline = staffed.binding.builderInputs.brief;
                assignStaffedExperiment?.(staffedKey, request.projectId, assignment, inline === undefined ? 0 : Buffer.byteLength(inline, "utf8"));
              }
            },
          });
          card = await render(request.args, true);
          if (staffed && card.tierExplicitlyAllowed) {
            for (const tuple of staffed.selected.equivalents) {
              const tier = staffingTier(tuple, rules.modelTiers);
              if (!tier || tuple.effort !== staffed.selected.primary.effort) continue;
              const alternate = await render(staffingArgs(staffed.binding, request.args[1]!, tier, tuple.effort), false)
                .catch((error: unknown) => { if (!(error instanceof StartRefusal)) throw error; });
              if (alternate && alternate.aboveDefault === card.aboveDefault) {
                alternateBuilds.set(tuple.providerId, { tier, card: alternate });
              }
            }
          }
        } catch (error) {
          if (error instanceof StartRefusal) reason = error.reasonCode;
          throw error;
        }
        reason = "invalid_builder_output";
        const validated = buildSchema.safeParse(card.build);
        if (!validated.success) throw new StartRefusal("invalid_builder_output", validated.error.message);
        build = validated.data;
        quotaLimit = card.quotaLimit;
        missingRoleGrants = card.missingRoleGrants;
      } else {
        const separator = request.args.indexOf("--");
        const explicitCard = request.args.slice(0, separator < 0 ? undefined : separator)
          .some(arg => arg === "--card" || arg.startsWith("--card="));
        // A leftover Card template setting does not configure Script mode.
        const scriptParentGuard = source && rules.templateFile && explicitCard
          ? await readProcessInstructions(source, rules.templateFile, signal, "templateFile")
            .then(template => parseTemplate(template, rules.templateFile).rules.requireCardParentRole === true)
            .catch(() => { signal.throwIfAborted(); return false; })
          : false;
        if (scriptParentGuard) {
          const selectors = scriptCardSelectors(request.args, true)!;
          const env = await builderEnvironment();
          const card = readCard(await showWorkBoardCard(env, selectors.key, signal), selectors.key, request.projectId);
          await checkCard(card, selectors.role, env, true);
        }
        if (source && !isProcessPath(rules.script)) throw new StartRefusal("invalid_builder_config", "Set script to a file relative to the Project Instructions clone.");
        if (!source && !isBuilderRemote(rules.remote)) throw new StartRefusal("invalid_builder_config", invalidRemote);
        if (!source && !isBuilderBranch(rules.branch)) throw new StartRefusal("invalid_builder_config", invalidBranch);
        const remote = source?.clonePath ?? (rules.remote || project.gitRemoteUrl);
        if (!remote || remote.startsWith("-")) throw new StartRefusal("invalid_builder_config", "Set Spawn Gate remote or configure a Git remote for the selected project before running start");
        const root = join(dirname(bb.storage.database().name), "checkouts", request.projectId);
        await mkdir(root, { recursive: true });
        const git = (args: string[]) => run("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args], root, signal, "", { ...process.env, GIT_TERMINAL_PROMPT: "0" });
        try { await stat(join(root, ".git")); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          await git(["init"]);
        }
        await git(["config", "remote.origin.url", remote]);
        sourceBranch = source?.branch ?? rules.branch;
        if (!sourceBranch) {
          const head = await git(["ls-remote", "--symref", "origin", "HEAD"]);
          const match = /^ref: refs\/heads\/([^\s]+)\s+HEAD$/m.exec(head);
          if (!match) throw new StartRefusal("builder_unavailable", "Set Spawn Gate branch or set the Git remote HEAD to its default branch, then rerun start");
          sourceBranch = match[1];
        }
        try {
          if (source) await run("git", ["--no-replace-objects", "cat-file", "-e", `${source.commit}^{commit}`], source.clonePath, signal);
          await git(["fetch", "--depth=1", "origin", source?.commit ?? `refs/heads/${sourceBranch}`]);
        } catch (error) {
          signal.throwIfAborted();
          if (!source) throw error;
          throw new StartRefusal("builder_unavailable", `Could not load the verified Project Instructions commit ${source.commit} from the local clone. Restore the process checkout and retry.`);
        }
        sourceCommit = (await git(["rev-parse", "FETCH_HEAD"])).trim();
        if (source && sourceCommit !== source.commit) throw new StartRefusal("builder_unavailable", "The fetched commit differs from the verified Project Instructions commit. Refresh the process checkout and retry.");
        await git(["checkout", "--force", "--detach", sourceCommit]);
        await git(["clean", "-ffdx"]);
        const candidate = join(root, rules.script), lexical = relative(root, candidate);
        if (isAbsolute(rules.script) || lexical === ".." || lexical.startsWith("../") || isAbsolute(lexical)) throw new StartRefusal("invalid_builder_config", "Set a repository-relative launch script inside the checkout");
        const script = await realpath(candidate).catch(error => {
          if (error.code !== "ENOENT") throw error;
          throw new StartRefusal("builder_unavailable", "Set script to a file on the selected builder branch, or publish the configured script there");
        });
        const inside = relative(await realpath(root), script);
        if (isAbsolute(rules.script) || inside === ".." || inside.startsWith("../") || isAbsolute(inside)) throw new StartRefusal("invalid_builder_config", "Set a repository-relative launch script inside the checkout");
        if (source && !isProcessPath(inside)) throw new StartRefusal("invalid_builder_config", "Set script to a tracked file inside the Project Instructions checkout.");
        reason = "builder_error";
        const env = {
          ...await builderEnvironment(), BB_PROJECT_ID: request.projectId, BB_THREAD_ID: request.parentThreadId,
          BB_SPAWN_GATE_ORDERED_FALLBACK: "1",
          BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK: "1",
          ...(host ? { BB_SPAWN_HOST_ID: host.id } : {}),
        };
        if (rules.script === workBoardBuilderPath && inside !== workBoardBuilderPath) {
          throw new StartRefusal("invalid_builder_config", "The Work Board builder must be a regular file at its configured path.");
        }
        let verifiedBuilder: Awaited<ReturnType<typeof readBuilderAuthority>> | undefined;
        if (inside === workBoardBuilderPath) {
          const readAuthority = () => readBuilderAuthority(bb, request.projectId, request.parentThreadId, request.args, env, signal);
          const initial = await readAuthority().catch(error => {
            if (error instanceof StartRefusal) reason = error.reasonCode;
            throw error;
          });
          verifiedBuilder = initial;
          refreshBuilderAuthority = async () => {
            try {
              const latest = await readAuthority();
              if (JSON.stringify(latest.authority) !== JSON.stringify(initial.authority)) {
                throw new StartRefusal("card_parent_role_unverified", "The Work Board builder authority changed during preparation. Retry the launch.");
              }
            } catch (error) {
              if (error instanceof StartRefusal) reason = error.reasonCode;
              throw error;
            }
          };
        }
        const python = script.endsWith(".py") ? await executable("python3", env) : undefined;
        bb.log.info(`Builder runtime: BB_CLI=${env.BB_CLI}; python3=${python ?? "not used"}`);
        const args = [...(python ? [script] : []), ...request.args];
        const inlineBrief = staffed?.binding.builderInputs.brief;
        const staging = inlineBrief === undefined ? undefined : await mkdtemp(join(tmpdir(), "spawn-gate-staffed-brief-"));
        let stdout: string;
        try {
          if (staging && inlineBrief !== undefined) {
            const briefFile = join(staging, "brief.md");
            await writeFile(briefFile, inlineBrief, { mode: 0o600 });
            args.push(`--brief-file=${briefFile}`);
          }
          stdout = await run(python ?? script, args, root, signal,
            JSON.stringify({ version: 1, projectId: request.projectId, parentThreadId: request.parentThreadId,
              ...(verifiedBuilder ? { workBoard: verifiedBuilder } : {}),
            }) + "\n", env, diagnostics);
        } finally {
          if (staging) await rm(staging, { recursive: true, force: true });
        }
        reason = "invalid_builder_output";
        let parsed: unknown;
        try { parsed = JSON.parse(stdout); } catch { throw new StartRefusal("invalid_builder_output", "Builder stdout must be one JSON object (v1); send logs to stderr"); }
        const validated = buildSchema.safeParse(parsed);
        if (!validated.success) {
          if (!structured) throw validated.error;
          throw new StartRefusal("invalid_builder_output", validated.error.message);
        }
        build = validated.data;
        try {
          const selectedCard = scriptCardSelectors(request.args);
          if (selectedCard && !scriptParentGuard) {
            const card = verifiedBuilder?.card ?? readCard(await showWorkBoardCard(env, selectedCard.key, signal), selectedCard.key, request.projectId);
            await checkCard(card, selectedCard.role, env);
          }
        } catch (error) {
          if (error instanceof StartRefusal) reason = error.reasonCode;
          throw error;
        }
      }
      if (source?.cardAdmissionRequired && (!cardScope || !refreshParentRole)) throw cardAdmissionRequired();
      if (build.spawn.parentThreadId !== request.parentThreadId) throw new StartRefusal("invalid_builder_output", "Builder parent must match the requested parent. Copy parentThreadId from the builder stdin into spawn.parentThreadId");
      try { applyTiers(build.spawn, build.providerPolicy?.eligible ?? [], effectiveTiers); }
      catch (error) {
        if (error instanceof StartRefusal) reason = error.reasonCode;
        throw error;
      }
      let selected = build.spawn.providerId;
      let actualTier = staffedTier, staffingFallback: string | undefined;
      if (staffed) {
        const { primary } = staffed.selected;
        if (!build.providerPolicy || selected !== primary.providerId || build.spawn.model !== primary.modelId ||
          build.spawn.reasoningLevel !== primary.effort) {
          throw new StaffingRefusal("gate_refused", "The builder does not authorize the exact agreed provider, model and effort.");
        }
        // Only Card mode supplies a structured, independently checked role tier ceiling.
        // Script mode keeps its role policy, but cannot substitute a different tier.
        if (rules.method === "card") build.providerPolicy.orderedFallback = true;
      }
      const eligible = build.providerPolicy?.eligible.find(item => item.providerId === selected);
      if (build.providerPolicy && (!eligible || (build.providerPolicy.pinned && eligible.model !== build.spawn.model))) {
        reason = "provider_not_allowed";
        throw new StartRefusal("provider_not_allowed", "Set spawn.providerId to an eligible provider and use its listed model for a pin. A pace reason cannot override role restrictions.");
      }
      if (host) {
        reason = "host_error";
        if (build.requiresHeavyLease && !request.requiresHeavyLease) await requireHeavySlots(bb.sdk, host, signal);
        await placeOnMachine(bb.sdk, host, project, build.spawn, signal);
      }
      const target = build.spawn.environment;
      const requested = staffed?.binding.builderInputs.environment;
      if (requested?.kind === "existing" && (target?.type !== "reuse" || target.environmentId !== requested.environmentId)) {
        throw new StaffingRefusal("gate_refused", "The builder cannot reuse the environment bound by the claim.");
      }
      if (requested?.kind === "worktree" && (target?.type !== "host" || target.workspace.type !== "managed-worktree" ||
        (requested.baseBranch && (target.workspace.baseBranch?.kind !== "named" || target.workspace.baseBranch.name !== requested.baseBranch)))) {
        throw new StaffingRefusal("gate_refused", "The builder cannot use the managed worktree bound by the claim.");
      }
      const defaultHost = project.sources?.find(source => source.isDefault)?.hostId;
      if (target?.type === "host" && !target.hostId && target.workspace.type !== "personal") {
        reason = "host_error";
        const parentEnvironment = parent.environmentId ? await bb.sdk.environments.get({ environmentId: parent.environmentId }) : null;
        const hostId = parentEnvironment?.hostId ?? defaultHost;
        if (!hostId) throw new StartRefusal("invalid_placement", "Cannot resolve execution host: set hostId or configure a project default source");
        target.hostId = hostId;
      }
      let executionHostId: string | undefined;
      let providerPace: z.infer<typeof paceReport> | undefined, peaks: Record<string, number | null> = {};
      if (build.providerPolicy && selected) {
        reason = "host_error";
        let hostId: string | null | undefined = host?.id ?? defaultHost;
        if (!host && target?.type === "reuse") {
          hostId = (await bb.sdk.environments.get({ environmentId: target.environmentId })).hostId;
        } else if (!host && target?.type === "host") {
          hostId = target.hostId ?? (await bb.sdk.system.config()).primaryHostId;
        } else if (!host && parent.archivedAt == null) {
          // BB places project-default children on the active parent's host.
          if (!parent.environmentId) throw new StartRefusal("parent_not_ready", "Wait for the parent environment to be ready, or specify an explicit child environment.");
          hostId = (await bb.sdk.environments.get({ environmentId: parent.environmentId })).hostId;
        }
        executionHostId = hostId ?? undefined;
        if (staffed?.protocol === 2 && staffed.expectedHostId && executionHostId !== staffed.expectedHostId) {
          throw new StartRefusal("invalid_placement", "The execution host changed during staffing preparation.");
        }
        if (staffed) {
          const route = target?.type === "reuse" ? { environmentId: target.environmentId }
            : { projectId: request.projectId, hostId: hostId ?? (await bb.sdk.system.config()).primaryHostId ?? undefined };
          if (await validateTuple(bb, staffed.selected.primary, route, signal) !== "available") {
            throw new StaffingRefusal("profile_invalid", "The selected model or effort is unavailable on the execution host.");
          }
          const alternatives = build.providerPolicy.pinned ? [] : await Promise.all(staffed.selected.equivalents.map(async tuple =>
            alternateBuilds.has(tuple.providerId) && await validateTuple(bb, tuple, route, signal) === "available" ? tuple : undefined));
          const choices = [staffed.selected.primary, ...alternatives.filter(tuple => tuple !== undefined)];
          // Supply exactly the tuples verified above. A second entry for a
          // provider must never shadow the same provider's validated model.
          build.providerPolicy.eligible = choices.map(tuple => ({
            providerId: tuple.providerId, model: tuple.modelId, reasoningLevel: tuple.effort,
          }));
        }
        let pacePolicy = build.providerPolicy;
        const reviewAuthor = !staffed && rules.method === "script" ? pacePolicy.reviewAuthorFallback : undefined;
        if (reviewAuthor && (!pacePolicy.eligible.some(item => item.providerId === reviewAuthor) ||
          pacePolicy.eligible.at(-1)?.providerId !== reviewAuthor)) {
          throw new StartRefusal("invalid_builder_output", "The review author must be the last eligible provider.");
        }
        if (reviewAuthor && pacePolicy.pinned && selected === reviewAuthor && !pacePolicy.reason?.trim()) {
          throw new StartRefusal("reason_required", "Give a reason for selecting the review author's provider.");
        }
        let selectionNote = "";
        if (!staffed && rules.method !== "card" && !pacePolicy.pinned && (pacePolicy.eligible.length > 1 || !!reviewAuthor)) {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
          const [routing, primaryHost, providerStates] = await Promise.all([
            quotaRouting(bb, hostId ?? undefined, deadline),
            Promise.resolve().then(() => bb.sdk.system.config()).then(config => config.primaryHostId).catch(() => undefined),
            hostId ? Promise.resolve().then(() => bb.sdk.system.providerStates({ hostId, signal: deadline })).catch(() => null) : null,
          ]);
          const placement = target?.type === "reuse" ? { environmentId: target.environmentId }
            : { projectId: request.projectId, hostId: hostId ?? undefined };
          const candidates = await Promise.all(pacePolicy.eligible.map(async entry => {
            const providerId = entry.providerId;
            const sameProvider = providerId === selected;
            const requestedModel = sameProvider ? build.spawn.model ?? entry.model : entry.model;
            const effort = sameProvider ? build.spawn.reasoningLevel ?? entry.reasoningLevel : entry.reasoningLevel;
            const route = routing(entry);
            const states = providerStates?.providers.filter(provider => provider.providerId === providerId);
            const models = hostId && states?.length === 1 && states[0].status === "ready"
              ? await Promise.resolve().then(() => bb.sdk.providers.models({ ...placement, providerId, preferCached: false, signal: deadline })).catch(() => null)
              : null;
            const matching = models && !models.modelLoadError
              ? models.models.filter(item => requestedModel ? item.id === requestedModel : item.isDefault) : [];
            const model = matching.length === 1 ? matching[0] : undefined;
            const modelId = model?.id ?? requestedModel;
            const isLocal = providerId === localProvider;
            const device = isLocal && modelId ? localModelIdentity(modelId)?.device : undefined;
            return { providerId, modelId: modelId ?? "", effort, hostId: hostId ?? undefined,
              familyKey: modelId ? cloudFamily(providerId, modelId)?.familyKey : undefined,
              route: !isLocal && route !== "unknown" ? route : undefined,
              local: device && primaryHost ? { hostId: primaryHost, device } : undefined,
              available: !!model && (!effort || (model.reasoningDiscovery === "known" &&
                model.supportedReasoningEfforts.some(item => item.reasoningEffort === effort))),
            };
          }));
          const decision = await selectCandidate(bb, candidates, signal, Date.now, Math.random, reviewAuthor);
          const base = { projectId: request.projectId, parentThreadId: request.parentThreadId,
            card: cardScope?.cardKey ?? null, sourceCommit, attemptId: request.workBoardLaunchId ?? null,
            operation: request.dryRun ? "dry-run" as const : "start" as const,
            evidenceAt: decision.evidenceAt, candidates: decision.evidence,
          };
          if (decision.state === "held") {
            reason = decision.reasonCode;
            recordSelection({ ...base, state: "held", reasonCode: decision.reasonCode, selected: null });
            throw new StartRefusal(decision.reasonCode, "No eligible provider has verified quota room or a free local-model slot. Retry the same start later.");
          }
          const winner = decision.candidate;
          const authorFallback = winner.providerId === reviewAuthor;
          if (authorFallback) selectionNote = `\nReview author provider selected: other providers lack confirmed readiness. Tuple: ${winner.providerId} / ${winner.modelId} / ${winner.effort ?? "default"}.`;
          recordSelection({ ...base, state: "selected", reasonCode: authorFallback ? "author_fallback" : decision.reasonCode,
            ...(authorFallback ? { selectionReason: "other providers lack confirmed readiness" } : {}),
            selected: { providerId: winner.providerId, modelId: winner.modelId,
              hostId: winner.hostId ?? null, device: winner.local?.device ?? null, reasoningLevel: winner.effort ?? null } });
          if (winner.providerId !== selected) delete build.spawn.serviceTier;
          selected = build.spawn.providerId = winner.providerId;
          build.spawn.model = winner.modelId;
          if (winner.effort === undefined) delete build.spawn.reasoningLevel;
          else build.spawn.reasoningLevel = winner.effort;
          pacePolicy = { ...pacePolicy, eligible: [{ providerId: selected, model: winner.modelId,
            reasoningLevel: winner.effort }], orderedFallback: false };
        }
        reason = "over_pace";
        const threshold = await paceThreshold();
        const { report, summary, fallback, ...measured } = await assessPace(bb, pacePolicy, { providerId: selected, model: build.spawn.model },
          hostId ?? undefined, threshold, signal).catch((error: unknown) => {
          if (staffed && !build.providerPolicy?.pinned && error instanceof StartRefusal && error.reasonCode === "over_pace") {
            throw new StaffingRefusal("no_valid_equivalent", "No approved equivalent has confirmed quota room.");
          }
          throw error;
        });
        if (reviewAuthor && pacePolicy.pinned && selected === reviewAuthor) {
          const pinReason = pacePolicy.reason!.trim();
          selectionNote = `\nReview author provider pinned: ${pinReason}. Tuple: ${selected} / ${build.spawn.model ?? "default"} / ${build.spawn.reasoningLevel ?? "default"}.`;
          recordSelection({ projectId: request.projectId, parentThreadId: request.parentThreadId,
            card: cardScope?.cardKey ?? null, sourceCommit, attemptId: request.workBoardLaunchId ?? null,
            operation: request.dryRun ? "dry-run" : "start", evidenceAt: Date.now(), candidates: [],
            state: "selected", reasonCode: "author_pin", selectionReason: pinReason,
            selected: { providerId: selected, modelId: build.spawn.model ?? "", hostId: hostId ?? null, device: null, reasoningLevel: build.spawn.reasoningLevel ?? null } });
        }
        if (staffed && !fallback && !report.overridden && staffed.selected.equivalents.length &&
          (report.providers.find(item => item.providerId === selected)?.pace ?? 0) >= threshold) {
          throw new StaffingRefusal("no_valid_equivalent", "No approved equivalent can run for this role at the same ceiling and effort.");
        }
        if (staffed) delete report.notice;
        providerPace = report;
        peaks = measured.peaks;
        let overrideNote = "";
        if (report.override) {
          const { providerId, pace, threshold, reason } = report.override;
          const quotedReason = reason.split(/\r\n|[\r\n]/).map(line => `> ${line}`).join("\n");
          overrideNote = `\nPace override for pinned ${providerId} at ${pace.toFixed(2)} (threshold ${threshold.toFixed(2)}).\n${quotedReason}`;
        } else if (report.overridden) {
          overrideNote = "\nPace override accepted for the requested provider.";
        }
        let fallbackNote = "";
        if (fallback && report.fallback) {
          build.spawn.providerId = fallback.providerId;
          build.spawn.model = fallback.model;
          build.spawn.reasoningLevel = fallback.reasoningLevel;
          delete build.spawn.serviceTier;
          const { fromProviderId, toProviderId, pace, threshold } = report.fallback;
          fallbackNote = `\nSelected ${toProviderId} because ${fromProviderId} reached pace ${pace.toFixed(2)} (threshold ${threshold.toFixed(2)}).`;
          const alternate = alternateBuilds.get(toProviderId);
          if (staffed && alternate) {
            actualTier = alternate.tier;
            quotaLimit = alternate.card.quotaLimit;
            missingRoleGrants = alternate.card.missingRoleGrants;
            build.brief = alternate.card.build.brief;
            build.spawn.title = alternate.card.build.spawn.title;
            build.spawn.permissionMode = buildSchema.parse(alternate.card.build).spawn.permissionMode;
            staffingFallback = fallbackNote.trim();
          }
        }
        build.brief = briefInput.parse(`${build.brief}\n\n## Provider pace\n${summary}${overrideNote}${fallbackNote}${selectionNote}`);
      }
      const used = build.spawn.providerId ? peaks[build.spawn.providerId] : undefined;
      if (quotaLimit !== undefined && used != null && used >= quotaLimit) {
        reason = "quota_exhausted";
        throw new StartRefusal("quota_exhausted", `${build.spawn.providerId} weekly quota is ${Math.round(used)}% used (limit ${quotaLimit}%). Retry after the window resets or choose another tier.`);
      }
      if (host) {
        reason = "host_error";
        await requireProviderReady(bb.sdk, host, build.spawn.providerId, signal);
      }
      signal.throwIfAborted();
      const common = { projectId: request.projectId, parentThreadId: request.parentThreadId, sourceBranch, sourceCommit,
        ...(host ? { hostId: host.id } : {}), ...(providerPace ? { providerPace } : {}),
        ...(experiment && !staffed ? { experimentArm: experiment.arm } : {}) };
      const recordMissingRoleGrants = () => {
        if (missingRoleGrants) recordRoleGrantEvent({
          ...missingRoleGrants, projectId: request.projectId, operation: mode, sourceCommit: common.sourceCommit,
        });
      };
      if (request.dryRun) {
        if (cardScope && refreshCard) await activeCards.inspect(cardScope, signal, refreshCard);
        await refreshBuilderAuthority?.();
        recordMissingRoleGrants();
        return { dryRun: true as const, ...common, build };
      }
      try {
        await refreshCard?.();
      } catch (error) {
        if (error instanceof StartRefusal) reason = error.reasonCode;
        throw error;
      }
      signal.throwIfAborted();
      if (staffed?.protocol === 2) await staffed.beforeReserve?.();
      reason = "admission_error";
      let reservationId: string | null = null;
      let wireAttemptId: string | undefined;
      if (ledger && cardScope && refreshCard) {
        const { role, cardKey, ...scope } = cardScope;
        wireAttemptId = staffed?.binding.attemptId ?? scheduledAttemptId ??
          ledger.findPending(scope.taskId, requestDigest)?.attemptId ?? randomUUID();
        attemptId = `${staffed?.protocol === 2 ? "staffing-v2" : staffed ? "staffing" : scheduledAttemptId ? "schedule" : "ordinary"}:${wireAttemptId}`;
        const binding = { localId: attemptId, attemptId: wireAttemptId, taskId: scope.taskId, bbProjectId: scope.bbProjectId, parentThreadId: request.parentThreadId,
          role, workBoardLaunchId: request.workBoardLaunchId, requestDigest, cardKey, sourceBranch, sourceCommit };
        const entry = ledger.bind(binding);
        reservationId = entry.reservationId;
        if (entry.childId && entry.phase !== "released") {
          if (staffed) throw new Error("Staffing dispatch already has a child");
          return { dryRun: false as const, ...common, threadId: entry.childId };
        }
        if (entry.phase !== "reserve_pending" || ledger.unresolved(scope.taskId, attemptId)) {
          throw new StartRefusal("project_active_card_launch_unresolved", "The earlier card start must be reconciled before another launch.", true);
        }
        const decision = await activeCards.reserve(scope, binding, signal, refreshCard);
        if (decision.status !== "off" && decision.status !== "reserved") {
          throw new StartRefusal("project_active_card_launch_unresolved", "The earlier card start must be reconciled before another launch.", true);
        }
        reservationId = decision.status === "reserved" ? decision.reservationId : null;
        if (!ledger.recordAdmission(attemptId, reservationId, binding)) throw admissionUnavailable();
      } else if (request.workBoardLaunchId) {
        throw admissionUnavailable();
      }
      async function settleNoStart(from: "reserved" | "off" | "dispatching") {
        if (!attemptId || !ledger?.transition(attemptId, from, "no_start")) return;
        if (!reservationId || !wireAttemptId) {
          ledger.transition(attemptId, "no_start", "released");
          return;
        }
        const settled = await activeCards.settle({ attemptId: wireAttemptId, reservationId, outcome: "no_start" },
          AbortSignal.timeout(10_000)).catch(() => undefined);
        if (settled?.status === "released") ledger.transition(attemptId, "no_start", "released");
      }
      try {
        if (refreshParentRole) {
          await refreshCard?.();
          await refreshParentRole();
        }
        await refreshBuilderAuthority?.();
        if (staffed) {
          const receipt = {
            actual: { tier: actualTier!, providerId: build.spawn.providerId!, modelId: build.spawn.model!, effort: build.spawn.reasoningLevel! },
            catalogRevision: staffed.selected.revision,
            ...(staffingFallback ? { fallbackReason: staffingFallback } : {}),
          };
          if (staffed.protocol === 2) await staffed.hooks.beforeAdmission(receipt, {
            hostId: executionHostId, environmentId: target?.type === "reuse" ? target.environmentId : undefined,
          });
          else await staffed.hooks.beforeAdmission(receipt);
        }
      } catch (error) {
        await settleNoStart(reservationId ? "reserved" : "off");
        throw error;
      }
      const marker = attemptId ? `spawn-gate-attempt ${randomUUID()}` : undefined;
      if (attemptId && marker && !ledger?.claimDispatch(attemptId, new Date().toISOString(), marker)) throw admissionUnavailable();
      enteredMint = true;
      const admission = await mint({
        projectId: request.projectId, parentThreadId: request.parentThreadId,
        brief: marker ? `${build.brief}\n\n${marker}` : build.brief,
        ...(attemptId ? { activeCardAttemptId: attemptId } : {}), ...(experiment && !staffed ? { experiment } : {}),
        ...(source?.cardAdmissionRequired ? { verifiedCardAdmission: true } : {}),
      }).catch(async error => {
        await settleNoStart("dispatching");
        throw error;
      });
      if (signal.aborted) {
        revoke(admission.token);
        await settleNoStart("dispatching");
        signal.throwIfAborted();
      }
      let threadId: string;
      let confirmedPlacement: { hostId: string | null; environmentId: string | null } | undefined;
      try {
        reason = "spawn_error";
        const thread = await bb.sdk.threads.spawn({ ...build.spawn, projectId: request.projectId, prompt: admission.prompt,
          environment: build.spawn.environment ?? { type: "project-default" }, senderThreadId: request.parentThreadId });
        threadId = thread.id;
        if (staffed?.protocol === 2) {
          confirmedPlacement = { hostId: null, environmentId: thread.environmentId ?? null };
        }
      } catch (error) {
        if (attemptId && ledger) {
          ledger.markUnknown(attemptId);
          if (reservationId && wireAttemptId) await activeCards.settle({ attemptId: wireAttemptId, reservationId, outcome: "unknown" }, AbortSignal.timeout(10_000)).catch(() => undefined);
        } else revoke(admission.token);
        throw error;
      }
      recordMissingRoleGrants();
      if (attemptId && !ledger?.recordChild(attemptId, threadId)) throw new Error("Could not save active card child");
      if (staffedKey) recordStaffedSuccess?.(staffedKey, threadId);
      if (confirmedPlacement?.environmentId) {
        const environmentId = confirmedPlacement.environmentId;
        const observed = await Promise.resolve().then(() => bb.sdk.environments.get({ environmentId,
          signal: AbortSignal.timeout(3_000) })).catch(() => null);
        confirmedPlacement.hostId = observed?.hostId ?? null;
      }
      if (staffed?.protocol === 2) staffed.hooks.child(threadId, confirmedPlacement);
      else staffed?.hooks.child(threadId);
      let result: z.infer<typeof attachmentResult> | undefined;
      if (attemptId && wireAttemptId && reservationId && cardScope && attachment) {
        const settled = await activeCards.settle({ attemptId: wireAttemptId, reservationId, outcome: "child_confirmed", threadId },
          AbortSignal.timeout(10_000)).catch(() => undefined);
        if (settled?.status === "attached") {
          ledger?.transition(attemptId, "child_confirmed", "attached");
          result = { status: "attached", card: attachment.card, role: attachment.role };
        } else {
          result = { status: "unconfirmed", card: attachment.card, role: attachment.role,
            message: "The child was started; Work Board attachment is pending reconciliation." };
        }
      } else {
        result = attachment ? await attachStartedThread(bb, attachment, threadId) : undefined;
        if (attemptId && result?.status !== "unconfirmed") ledger?.transition(attemptId, "child_confirmed", "attached");
      }
      if (staffed) staffed.hooks.attached(result?.status === "attached");
      return { dryRun: false as const, ...common, threadId, ...(result ? { attachment: result } : {}) };
    };
    const isHold = (error: unknown) => error instanceof StaffingV2Hold ||
      (error instanceof StartRefusal && (error.reasonCode.startsWith("project_active_card_") || error.reasonCode === "quota_unavailable" ||
        ["reason_required", "builder:reason_required"].includes(error.reasonCode)));
    const startedOrUnknown = () => {
      const row = attemptId ? ledger?.get(attemptId) : undefined;
      if (!row) return enteredMint;
      return row.childId !== null || ["dispatching", "unknown", "child_confirmed", "attached"].includes(row.phase);
    };
    const next = (queues.get(request.projectId) ?? Promise.resolve()).catch(() => {}).then(operation);
    queues.set(request.projectId, next);
    try {
      const result = await next;
      const pace = result.dryRun ? undefined : result.providerPace;
      record(request.projectId, mode, "success", pace || (experiment && !staffed) ? {
        fallback: pace?.fallback, override: pace?.override,
        ...(!result.dryRun && pace?.notice ? { paceNotice: { ...pace.notice, childThreadId: result.threadId } } : {}),
        paceReadings: pace?.providers.flatMap(({ providerId, sourceKind }) => sourceKind ? [{ providerId, sourceKind }] : []),
        ...(experiment && !staffed && !result.dryRun ? { experiment, childThreadId: result.threadId } : {}),
        parentThreadId: request.parentThreadId, sourceCommit, card: builderCard(request.args),
      } : undefined);
      return result;
    } catch (failure) {
      const error = ledger && failure instanceof WorkBoardReadError ? admissionUnavailable() : failure;
      if (error instanceof StartRefusal && error.reasonCode.startsWith("project_active_card_")) reason = error.reasonCode;
      const authorityRefusal = error instanceof StartRefusal && (isCardParentRefusal(error) || isCardAdmissionRefusal(error));
      if (error instanceof StartRefusal && (authorityRefusal || error.reasonCode === "builder:invalid_scope")) reason = error.reasonCode;
      if (tracked) {
        const firstCode = readBuilderRefusal(diagnostics.stderr.split("\n", 1)[0] ?? "")?.reasonCode;
        if (reason === "builder_error" && diagnostics.exitCode) {
          const code = firstCode ?? readBuilderRefusal(diagnostics.stderr.trimEnd().split("\n").at(-1) ?? "", builderRefusal)?.reasonCode;
          if (code) reason = `builder:${code}`;
        }
        // A free-form diagnostic can echo the task or a credential.
        record(request.projectId, mode, signal.aborted ? "cancelled" : reason, {
          parentThreadId: request.parentThreadId, sourceCommit, card: builderCard(request.args),
          stderr: firstCode ? JSON.stringify({ reasonCode: firstCode }) : null,
          ...(experiment && !staffed && !request.dryRun ? { experiment } : {}),
        });
        // Only a confirmed no-start counts as a refusal; a hold or an unknown outcome records nothing.
        if (staffedKey && experiment && !request.dryRun && !signal.aborted && !isHold(error) && !startedOrUnknown()) {
          recordStaffedRefusal?.(staffedKey, reason);
        }
      }
      if (authorityRefusal && !enteredMint && !signal.aborted) {
        if (staffed) throw new StaffingRefusal("gate_refused", `${error.reasonCode}: ${error.message}`);
        throw error;
      }
      if (error instanceof StartRefusal && (enteredMint || signal.aborted ||
        (!structured && error.reasonCode !== "quota_unavailable" && !error.reasonCode.startsWith("project_active_card_")))) throw new Error(error.message);
      throw error;
    } finally {
      if (queues.get(request.projectId) === next) queues.delete(request.projectId);
    }
  };
}

export async function startV2(start: ReturnType<typeof createStart>, input: Request, signal?: AbortSignal): Promise<z.infer<typeof startV2Output>> {
  try {
    return { outcome: "success", result: await start(input, signal, true) };
  } catch (error) {
    if (!(error instanceof StartRefusal)) throw error;
    return { outcome: "refused", reasonCode: error.reasonCode, retryable: error.retryable, message: error.message };
  }
}
