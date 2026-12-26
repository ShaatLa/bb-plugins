import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { errorMessage } from "../shared/errors";
import type { StartMode } from "./store";

export const GATE_PLUGIN_ID = "spawn-gate";
/** A policy read that failed: nothing is known, so nothing is launched on a guess. */
export class PolicyReadError extends Error {
  constructor(cause: unknown) { super(`could not read the Spawn Gate launch policy (${errorMessage(cause)}); try again`); this.name = "PolicyReadError"; }
}
const READ_TIMEOUT_MS = 10_000;
const gateConfig = z.object({ enabled: z.boolean(), method: z.enum(["script", "card", "instruction"]), machine: z.string().optional() }).passthrough();

/**
 * How the bb project's sessions are launched and which machine (if any) Spawn Gate pins:
 * `spawn_gate` when Spawn Gate is enabled in Script or Card mode, else `preset`
 * (Spawn Gate absent, off or in instruction mode). A failed or unreadable answer throws, never falls back to a preset.
 */
export async function resolveGatePolicy(bb: BbPluginApi, bbProjectId: string): Promise<{ mode: StartMode; machine: string; method: "card" | "script" | "instruction" | null }> {
  let installed: boolean;
  try {
    installed = (await bb.sdk.plugins.list({ signal: AbortSignal.timeout(READ_TIMEOUT_MS) })).plugins.some((plugin) => plugin.id === GATE_PLUGIN_ID && plugin.enabled);
  } catch (error) { throw new PolicyReadError(error); }
  if (!installed) return { mode: "preset", machine: "", method: null };
  try {
    const config = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN_ID, method: "config.get", input: { projectId: bbProjectId }, outputSchema: gateConfig, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    return { mode: config.enabled && config.method !== "instruction" ? "spawn_gate" : "preset", machine: (config.machine ?? "").trim(), method: config.enabled ? config.method : null };
  } catch (error) { throw new PolicyReadError(error); }
}

/**
 * How the bb project's sessions are launched: `spawn_gate` when Spawn Gate is enabled in Script or Card mode, else `preset`
 * (Spawn Gate absent, off or in instruction mode). A failed or unreadable answer throws, never falls back to a preset.
 */
export async function resolveMode(bb: BbPluginApi, bbProjectId: string): Promise<StartMode> {
  return (await resolveGatePolicy(bb, bbProjectId)).mode;
}

const startOutput = z.object({ dryRun: z.boolean(), threadId: z.string().optional() }).passthrough();
/** Spawn Gate's `start` with a builder's args; throws what the call threw. */
export async function callStart(bb: BbPluginApi, input: { projectId: string; parentThreadId: string; args: string[]; dryRun: boolean }) {
  return bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN_ID, method: "start", input, outputSchema: startOutput });
}

const startV2Output = z.union([
  z.object({ outcome: z.literal("success"), result: startOutput }).passthrough(),
  z.object({ outcome: z.literal("refused"), reasonCode: z.string(), retryable: z.boolean(), message: z.string() }).passthrough(),
]);
/**
 * Spawn Gate's `start.v2` for a start of a project with an active-card limit: the same input as `start`, plus the id of the Work Board launch row it was claimed under, so
 * Spawn Gate maps one launch to one attempt. A refusal is confirmed before anything minted; anything thrown may have started a session.
 */
export async function callStartV2(bb: BbPluginApi, input: { projectId: string; parentThreadId: string; args: string[]; machine?: string } & ({ dryRun: false; workBoardLaunchId: string } | { dryRun: true })) {
  return bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN_ID, method: "start.v2", input, outputSchema: startV2Output });
}

const tierStartOutput = z.union([
  z.object({ outcome: z.literal("success"), threadId: z.string() }).passthrough(),
  z.object({ outcome: z.literal("refused"), reasonCode: z.string(), message: z.string() }).passthrough(),
]);
/** Spawn Gate's `tiers.start.v1`: a root session in `projectId` on the first available model of a tier of `tierProjectId`. */
export async function callTierStart(bb: BbPluginApi, input: { projectId: string; tierProjectId: string; tier: string; title: string; brief: string; reasoningLevel: string; permissionMode: "auto" }) {
  return bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN_ID, method: "tiers.start.v1", input, outputSchema: tierStartOutput });
}

const tierConfig = z.object({ modelTiers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional() }).passthrough();
/** The model tiers of a bb project in Spawn Gate, each with its targets in order. */
export async function readModelTiers(bb: BbPluginApi, bbProjectId: string): Promise<{ name: string; models: string[] }[]> {
  const config = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN_ID, method: "config.get", input: { projectId: bbProjectId, key: "modelTiers" }, outputSchema: tierConfig, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  return Object.entries(config.modelTiers ?? {}).map(([name, value]) => ({ name, models: Array.isArray(value) ? value : [value] }));
}

/** The code a builder wrote on the first line of its stderr, which Spawn Gate's error message carries. */
export const reasonCodeOf = (message: string) => /"reasonCode"\s*:\s*"([a-z][a-z0-9_]{0,39})"/.exec(message)?.[1] ?? null;

const REFUSING_CODES = new Set(["forbidden", "not_found", "conflict", "invalid", "invalid_json", "invalid_input", "unknown_method"]);
// Spawn Gate's refusals before anything is minted or spawned (START-CONTRACT): builder failure, pace and provider refusals, parent, project and placement checks.
const PRE_SPAWN = /(?:^|\s)(?:exited -?\d+:|timed out after 60 seconds|output exceeds 1 MiB)|^(?:Builder |Use a parent thread|start requires Script(?: or Card)? mode|Provider pace |Pinned provider |Set |Cannot resolve|Machine |Wait for the parent|Project has no source|The builder selected|Workspace directory|The project source|Heavy Slots|Provider ".+" is not ready|Could not load the verified|The fetched commit|Use a ready environment)/;
/**
 * Only a definite answer is a refusal: the call was rejected at the plugin boundary, or its handler failed with one of Spawn Gate's
 * pre-spawn messages. Anything else (a lost response, a failed spawn call, an unknown message) may have started a session.
 */
export function isDefiniteRefusal(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
  if (typeof code === "string" && REFUSING_CODES.has(code)) return true;
  return code === "handler_error" && PRE_SPAWN.test(errorMessage(error).replace(/^HTTP \d+:\s*/, "").trim());
}

// The refusals that say "not now" rather than "never": the provider's pace or readiness, and a parent environment that is not ready yet.
const RETRYABLE = /^(?:Provider pace |Provider ".+" is not ready|Wait for the parent)/;
/** A definite refusal that only asks to wait; a manual start ends on it as "not now" instead of being retried. */
export const isRetryableRefusal = (error: unknown) => isDefiniteRefusal(error) && RETRYABLE.test(errorMessage(error).replace(/^HTTP \d+:\s*/, "").trim());
