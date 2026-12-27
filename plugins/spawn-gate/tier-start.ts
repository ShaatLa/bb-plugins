import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { LaunchActivity } from "./launch-activity";
import { briefInput } from "./start";
import { hasAllowlist, modelRefusal, splitTarget, tierName, type ModelTiers } from "./tiers";

export const tierStartInput = z.object({
  projectId: z.string().regex(/^proj_[a-z0-9]+$/), tierProjectId: z.string().regex(/^proj_[a-z0-9]+$/), tier: tierName,
  title: z.string().min(1).max(1000), brief: briefInput, reasoningLevel: z.string().min(1).max(1000).optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
}).strict();
const skip = z.object({ providerId: z.string(), model: z.string(), reason: z.string() }).strict();
export const tierStartOutput = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("success"), threadId: z.string(), hostId: z.string(), providerId: z.string(), model: z.string() }).strict(),
  z.object({ outcome: z.literal("refused"), tier: tierName, reasonCode: z.string(), message: z.string(), retryable: z.boolean(), skipped: z.array(skip) }).strict(),
]);

type Candidate = ReturnType<typeof splitTarget>;
type PermissionMode = NonNullable<z.infer<typeof tierStartInput>["permissionMode"]>;
type Workspace = { type: "personal" } | { type: "managed-worktree"; baseBranch: { kind: "default" } } | { type: "unmanaged"; path: string | null };

/** The project and the host a root session of it starts on; a null host cannot be determined. */
export async function rootHost(bb: BbPluginApi, projectId: string, signal: AbortSignal) {
  const project = await bb.sdk.projects.get({ projectId, signal });
  const primary = (await bb.sdk.system.config({ signal })).primaryHostId;
  const sources = [...new Set(project.sources.map(source => source.hostId))];
  const hostId = project.kind === "personal" ? primary : primary && sources.includes(primary) ? primary : sources.length === 1 ? sources[0] : null;
  return { project, hostId };
}

export const tierCandidates = (tiers: ModelTiers, tier: string): Candidate[] | undefined => {
  const value = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined;
  return value ? (Array.isArray(value) ? value : [value]).map(splitTarget) : undefined;
};

export type TierLaunch = {
  projectId: string; tier: string; hostId: string; workspace: Workspace; title: string; reasoningLevel?: string; candidates: Candidate[];
  /** Why the launch's own rules pass over a candidate. Such a skip does not make the refusal retryable. */
  excluded: (candidate: Candidate) => string | undefined;
  permissionMode: (providerId: string) => PermissionMode | undefined;
  /** Builds the prompt right before the spawn; `failed` runs when the spawn throws. */
  prompt: () => { text: string; failed?: () => void };
};

/** Starts a root session on the first candidate that is ready, in the given order. */
export async function launchTier(bb: BbPluginApi, launch: TierLaunch, signal: AbortSignal, activity?: LaunchActivity) {
  const { projectId, tier, hostId, reasoningLevel, candidates } = launch;
  const states = await Promise.resolve().then(() => bb.sdk.system.providerStates({ hostId, signal })).catch(() => null);
  const skipped: z.infer<typeof skip>[] = [];
  let excluded = 0;
  const ready: Candidate[] = [];
  const unanswered: Candidate[] = [];
  // One answer holds a provider's whole catalog, so this start reads it once.
  const readCatalog = (providerId: string) => Promise.resolve().then(() => bb.sdk.providers.models({ projectId, hostId, providerId, preferCached: false, signal })).catch(() => null);
  const catalogs = new Map<string, Awaited<ReturnType<typeof readCatalog>>>();
  for (const candidate of candidates) {
    const { providerId, model } = candidate;
    const rule = launch.excluded(candidate);
    if (rule) { excluded++; skipped.push({ ...candidate, reason: rule }); continue; }
    if (states?.providers.filter(p => p.providerId === providerId && p.status === "ready").length !== 1) { skipped.push({ ...candidate, reason: "provider not ready" }); continue; }
    if (!catalogs.has(providerId)) catalogs.set(providerId, await readCatalog(providerId));
    const catalog = catalogs.get(providerId);
    if (catalog?.modelLoadError?.code === "timeout") { unanswered.push(candidate); continue; }
    const matches = catalog && !catalog.modelLoadError ? catalog.models.filter(item => item.id === model) : [];
    if (matches.length !== 1 || (reasoningLevel && (matches[0].reasoningDiscovery !== "known" || !matches[0].supportedReasoningEfforts.some(e => e.reasoningEffort === reasoningLevel)))) { skipped.push({ ...candidate, reason: "model or reasoning level unavailable" }); continue; }
    ready.push(candidate);
  }
  // A model list that timed out is not a refusal; confirmed models still come first.
  const usable = [...ready, ...unanswered];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  const quota = usable.length ? await Promise.resolve().then(() => bb.sdk.plugins.callRpc({ pluginId: "tokenomos", method: "limits.room.v2", input: { hostId, candidates: usable.map(({ providerId, model }) => ({ providerId, modelId: model })) }, outputSchema: z.unknown(), signal: deadline })).catch(() => null) : null;
  const result = z.object({ version: z.literal(2), hostId: z.string(), results: z.array(z.object({ providerId: z.string(), modelId: z.string(), familyKey: z.string().optional(), state: z.string(), route: z.string(), observedAt: z.number().optional(), validUntil: z.number().optional() })) }).safeParse(quota);
  const winner = usable.find(candidate => {
    const rows = result.success && result.data.hostId === hostId ? result.data.results.filter(row => row.providerId === candidate.providerId && row.modelId === candidate.model && row.familyKey === undefined) : [];
    const row = rows.length === 1 ? rows[0] : undefined;
    if (row?.state === "exhausted" && ["direct", "pooled"].includes(row.route) && row.observedAt !== undefined && row.observedAt <= Date.now() && row.validUntil !== undefined && row.validUntil > Date.now()) { skipped.push({ ...candidate, reason: "quota exhausted" }); return false; }
    return true;
  });
  if (!winner) return { outcome: "refused" as const, tier, reasonCode: "tier_unavailable", message: `No model in tier ${tier} is available.`, retryable: skipped.length > excluded, skipped };
  signal.throwIfAborted();
  const permissionMode = launch.permissionMode(winner.providerId);
  const prompt = launch.prompt();
  const spawning = activity?.spawning(projectId);
  const child = await bb.sdk.threads.spawn({ projectId, title: launch.title, prompt: prompt.text, environment: { type: "host", hostId, workspace: launch.workspace }, providerId: winner.providerId, model: winner.model,
    ...(reasoningLevel ? { reasoningLevel: reasoningLevel as "low" | "medium" | "high" | "xhigh" } : {}), ...(permissionMode ? { permissionMode } : {}),
    executionInputSources: { providerId: "explicit", model: "explicit", ...(reasoningLevel ? { reasoningLevel: "explicit" } : {}), ...(permissionMode ? { permissionMode: "explicit" } : {}) } })
    .catch((error: unknown) => { spawning?.threw(); prompt.failed?.(); throw error; });
  spawning?.confirmed();
  return { outcome: "success" as const, threadId: child.id, hostId, ...winner };
}

export function createTierStart(bb: BbPluginApi, policy: (id: string) => { enabled: boolean; modelTiers: ModelTiers }, activity?: LaunchActivity) {
  const launch = async (input: z.infer<typeof tierStartInput>, signal: AbortSignal) => {
    const { projectId, tierProjectId, tier } = input;
    const refuse = (reasonCode: string, message: string, retryable = false) =>
      ({ outcome: "refused" as const, tier, reasonCode, message, retryable, skipped: [] });
    const projects = await bb.sdk.projects.list({ signal });
    if (!projects.some(p => p.id === projectId) || !projects.some(p => p.id === tierProjectId)) return refuse("unknown_project", "Both projects must exist.");
    const rules = policy(projectId);
    if (rules.enabled) return refuse("governed_destination", "Spawn Gate enforcement is enabled in the destination.");
    const candidates = tierCandidates(policy(tierProjectId).modelTiers, tier);
    if (!candidates) return refuse("unknown_tier", `Unknown tier ${tier}.`);
    const { project, hostId } = await rootHost(bb, projectId, signal);
    if (!hostId) return refuse("placement_unavailable", "Cannot determine the destination's root execution host.", true);
    // Pin the verified host while preserving the root default: a fresh worktree
    // for a Git checkout, the project checkout for an unborn or non-Git source.
    let workspace: Workspace;
    if (project.kind === "personal") workspace = { type: "personal" };
    else {
      const branches = await Promise.resolve().then(() => bb.sdk.projects.branches({ projectId, hostId, limit: "1", signal })).catch(() => null);
      if (!branches || branches.checkout.kind === "unknown") return refuse("placement_unavailable", "Cannot verify the destination's default workspace.", true);
      workspace = "headSha" in branches.checkout && branches.checkout.headSha
        ? { type: "managed-worktree", baseBranch: { kind: "default" } } : { type: "unmanaged", path: null };
    }
    return launchTier(bb, {
      projectId, tier, hostId, workspace, title: input.title, reasoningLevel: input.reasoningLevel, candidates,
      excluded: ({ providerId, model }) => hasAllowlist(rules.modelTiers) && modelRefusal(rules.modelTiers, providerId, model) ? "destination allowlist" : undefined,
      permissionMode: () => input.permissionMode,
      prompt: () => ({ text: input.brief }),
    }, signal, activity);
  };
  return async (input: z.infer<typeof tierStartInput>, signal: AbortSignal) => {
    const flight = activity?.request(input.projectId);
    flight?.run();
    try { return await launch(input, signal); }
    finally { flight?.done(); }
  };
}
