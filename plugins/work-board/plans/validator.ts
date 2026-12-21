import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { isAbsolute, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksStore } from "../db";
import { command } from "../shared/command";
import { errorMessage } from "../shared/errors";
import { assertNoSecrets } from "../shared/secret-guard";
import { PlanError, type PlanStore, type ReviewGuard } from "./store";

/**
 * Plan-form validation at review entry. A host-local registry binds a tracker to a standalone Python script of its bb project's
 * process clone and the SHA-256 of its bytes. Work Board runs the script on the exact saved plan before the plan is submitted
 * and refuses on its answer. Work Board knows only the protocol, never the rules.
 */

export const VALIDATOR_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 15_000;
const SOURCE_TIMEOUT_MS = 12_000;
const PROVIDER = "project-instructions";
export const registryPath = () => join(os.homedir(), ".bb", "work-board-plan-validators.json");

const registration = z.object({
  project: z.string().regex(/^proj_[A-Za-z0-9_-]+$/),
  script: z.string().max(500).regex(/^[A-Za-z0-9._/-]+\.py$/).refine(path => path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git"), "script must be a relative path inside the clone"),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type Registration = z.infer<typeof registration>;

const answer = z.union([
  z.object({ version: z.literal(1), ok: z.literal(true) }).strict(),
  z.object({
    version: z.literal(1), ok: z.literal(false),
    reasonCode: z.string().regex(/^[a-z0-9_]{1,40}$/),
    diagnostics: z.array(z.string().min(1).max(500)).min(1).max(20),
  }).strict(),
]);

const sourceResult = z.object({
  projectId: z.string(), configured: z.boolean(), enabled: z.boolean(),
  clonePath: z.string().nullable(), head: z.string().nullable(), originHead: z.string().nullable(),
  state: z.string(),
});
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The validator could not give an answer; `reason` is written for the agent and never carries the script's own output. */
export class ValidatorUnavailable extends Error {}

/** The tracker's registration: null when the file or the entry is missing (the validator is off); a malformed registry throws. */
export function registeredPlanValidator(trackerId: string): Registration | null {
  const path = registryPath();
  let bytes: Buffer;
  try { bytes = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ValidatorUnavailable(`the registry ${path} cannot be read`);
  }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ValidatorUnavailable(`the registry ${path} is not a UTF-8 JSON object`); }
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new ValidatorUnavailable(`the registry ${path} is not a UTF-8 JSON object`);
  if (!Object.hasOwn(data, trackerId)) return null;
  const parsed = registration.safeParse((data as Record<string, unknown>)[trackerId]);
  if (!parsed.success) throw new ValidatorUnavailable("the registration of this tracker is malformed (expected project, script and sha256, nothing else)");
  return parsed.data;
}

const GIT_ENV = { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };

type Source = { clonePath: string; commit: string };
async function pinnedSource(bb: BbPluginApi, projectId: string): Promise<Source> {
  let source: z.infer<typeof sourceResult>;
  try {
    source = await bb.sdk.plugins.callRpc({ pluginId: PROVIDER, method: "source.get", input: { projectId, sync: false }, outputSchema: sourceResult, signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) });
  } catch { throw new ValidatorUnavailable("Project Instructions did not answer source.get"); }
  if (source.projectId !== projectId) throw new ValidatorUnavailable("Project Instructions answered for another project");
  if (!source.enabled || !source.configured || source.state !== "fresh") throw new ValidatorUnavailable(`the process clone is not usable (Project Instructions state: ${source.state.replace(/[^a-z_]/g, "").slice(0, 30)})`);
  if (!source.clonePath || !isAbsolute(source.clonePath) || !source.head || !sha.test(source.head) || source.head !== source.originHead)
    throw new ValidatorUnavailable("Project Instructions returned an incomplete or unverified source");
  return { clonePath: source.clonePath, commit: source.head };
}

/** The bytes of one regular file of the pinned commit, read from git's object store: the shared clone is not touched. */
async function scriptAt({ clonePath, commit }: Source, path: string): Promise<Buffer> {
  const git = (args: string[]) => command("git", ["-c", "core.hooksPath=/dev/null", ...args], clonePath, new AbortController().signal, { timeoutMs: GIT_TIMEOUT_MS, env: GIT_ENV, separateStdout: true });
  try {
    const listed = await git(["ls-tree", "-z", "--full-tree", commit, "--", path]);
    const entry = listed.code === 0 ? /^(?:100644|100755) blob ([0-9a-f]{40,64})\t(.+)\0$/s.exec(listed.stdout ?? "") : null;
    if (!entry || entry[2] !== path) throw new ValidatorUnavailable(`${path} is not a regular file of the pinned commit`);
    const blob = await git(["cat-file", "blob", entry[1]!]);
    if (blob.code !== 0) throw new ValidatorUnavailable(`${path} cannot be read from the pinned commit`);
    return Buffer.from(blob.stdout ?? "", "utf8");
  } catch (error) {
    if (error instanceof ValidatorUnavailable) throw error;
    throw new ValidatorUnavailable(`${path} cannot be read from the pinned commit (it must be UTF-8 text under 1 MB)`);
  }
}

const PYTHONS = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"];
function python() {
  for (const candidate of PYTHONS) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  throw new ValidatorUnavailable("no Python 3 interpreter was found on this machine");
}

const failureOf = (error: unknown) => {
  const message = errorMessage(error);
  return /timed out/.test(message) ? "it timed out after 60 seconds" : /exceeds 1 MB/.test(message) ? "its output exceeded 1 MB" : /not valid UTF-8/.test(message) ? "its output is not valid UTF-8" : "it could not be started";
};

/** Runs the checked script bytes in a clean temporary directory with a minimal environment; the answer is strictly validated. */
export async function runValidator(bytes: Buffer, input: { taskKey: string; planVersion: number; body: string }, interpreter = python()) {
  const temp = await mkdtemp(join(os.tmpdir(), "bb-plan-validator-"));
  try {
    const script = join(temp, "script", "validator.py"), work = join(temp, "work");
    await mkdir(join(temp, "script")); await mkdir(work);
    await writeFile(script, bytes, { mode: 0o400 });
    const env = { PATH: GIT_ENV.PATH, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", HOME: work, TMPDIR: work };
    let result;
    try {
      result = await command(interpreter, ["-I", "-S", "-X", "utf8", script], work, new AbortController().signal, {
        input: JSON.stringify({ version: 1, ...input }), separateStdout: true, timeoutMs: VALIDATOR_TIMEOUT_MS, env,
      });
    } catch (error) { throw new ValidatorUnavailable(`the validator failed: ${failureOf(error)}`); }
    if (result.code !== 0) throw new ValidatorUnavailable(`the validator exited with code ${result.code}`);
    let value: unknown;
    try { value = JSON.parse(result.stdout ?? ""); } catch { throw new ValidatorUnavailable("the validator printed no single JSON object"); }
    const parsed = answer.safeParse(value);
    if (!parsed.success) throw new ValidatorUnavailable("the validator's answer does not match protocol v1");
    if (parsed.data.ok) return { ok: true as const };
    const diagnostics = parsed.data.diagnostics.map(line => line.replace(/[\u0000-\u001f\u007f]+/g, " ").trim());
    if (diagnostics.some(line => !line)) throw new ValidatorUnavailable("the validator's answer does not match protocol v1");
    try { for (const line of diagnostics) assertNoSecrets(line, "diagnostic"); }
    catch { throw new ValidatorUnavailable("the validator's diagnostics contain a secret-like value, so they are not shown"); }
    return { ok: false as const, reasonCode: parsed.data.reasonCode, diagnostics };
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export function createPlanValidation(bb: BbPluginApi, tasks: TasksStore, plans: PlanStore, deps: { python?: string } = {}) {
  const queues = new Map<string, Promise<void>>();
  /** One review-entry operation per card at a time. */
  function serialized<T>(taskId: string, work: () => Promise<T>): Promise<T> {
    const run = (queues.get(taskId) ?? Promise.resolve()).then(work);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(taskId, tail);
    void tail.then(() => { if (queues.get(taskId) === tail) queues.delete(taskId); });
    return run;
  }
  const tracker = (taskId: string) => {
    const task = tasks.getTask(taskId);
    const project = task && tasks.getProject(task.projectId);
    if (!task || !project) throw new Error(`Task not found: ${taskId}`);
    return { task, project };
  };
  const registryNow = (trackerId: string) => {
    try { return JSON.stringify(registeredPlanValidator(trackerId)); } catch { return "unreadable"; }
  };
  const unavailable = (key: string, version: number, reason: string) => new PlanError("plan_invalid",
    `${key}: plan v${version} was not submitted: the plan validator could not run (${reason}). Nothing changed and no reviewer was notified. Run the same command again in a minute; if it keeps failing, tell the owner that this project's plan validator is broken.`);

  /**
   * Validates the saved plan before a review entry. Returns the guard for the entry's transaction, which refuses the entry when the plan
   * (version, state), the project link or the registration is no longer what was validated. `run: false` only takes that snapshot.
   * Throws a PlanError when the validator refuses or cannot answer, or when the process clone moved while it ran.
   */
  async function check(taskId: string, { run = true } = {}): Promise<ReviewGuard> {
    const { task, project } = tracker(taskId);
    const plan = plans.get(taskId);
    if (!plan) throw new PlanError("plan_invalid", `${task.key} has no plan`);
    const { version, state } = plan, linked = project.linkedBbProjectId;
    const fingerprint = registryNow(project.id);
    const guard: ReviewGuard = (stored, current) => {
      if (stored.version !== version || stored.state !== state || current.projectId !== task.projectId ||
          tasks.getProject(current.projectId)?.linkedBbProjectId !== linked || registryNow(project.id) !== fingerprint)
        throw new PlanError("plan_conflict", `${task.key}: the plan, its project link or the validator registration changed while the plan was validated; nothing was submitted. Run the same command again.`);
    };
    if (!run) return guard;
    let entry: Registration | null;
    try { entry = registeredPlanValidator(project.id); }
    catch (error) { throw unavailable(task.key, version, errorMessage(error)); }
    if (!entry) return guard;
    try {
      if (entry.project !== linked) throw new ValidatorUnavailable("the registration names another bb project than this tracker's link");
      const source = await pinnedSource(bb, entry.project);
      const bytes = await scriptAt(source, entry.script);
      if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256)
        throw new ValidatorUnavailable(`${entry.script} at commit ${source.commit.slice(0, 12)} does not match the approved SHA-256`);
      const outcome = await runValidator(bytes, { taskKey: task.key, planVersion: version, body: plan.requested.body }, deps.python);
      if (!outcome.ok)
        throw new PlanError("plan_invalid", [
          `${task.key}: plan v${version} was not submitted: the project's plan validator refused it (${outcome.reasonCode}). No reviewer was notified.`,
          ...outcome.diagnostics.map(line => `- ${line}`),
          `Fix the plan, save a new version (\`bb work-board plan edit ${task.key} … --base-version ${version}\`) and submit again.`,
        ].join("\n"));
      // The clone moving during the run does not prove the script that ran is the one now registered: refuse the result.
      const after = await pinnedSource(bb, entry.project);
      if (after.commit !== source.commit)
        throw new PlanError("plan_conflict", `${task.key}: the process clone moved while the plan was validated; nothing was submitted. Run the same command again.`);
    } catch (error) {
      if (error instanceof ValidatorUnavailable) throw unavailable(task.key, version, error.message);
      throw error;
    }
    return guard;
  }
  return { serialized, check };
}
