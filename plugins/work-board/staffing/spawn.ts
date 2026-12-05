import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { errorMessage } from "../shared/errors";
import { normalizeQuota } from "./quota";
import { attemptInput, profileListSchema, SPAWN_GATE, spawnOutcomeSchema, type ProfileList, type QuotaObservation, type SpawnOutcome } from "../shared/staffing";

const READ_MS = 10_000;
/** Spawn Gate's start methods take as long as a launch does; the caller's own abort ends the wait. */
const START_MS = 5 * 60_000;
export type StartMethod = "staffing.start.v1" | "staffing.emergency.start.v1";

export const rpcCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : undefined;
/** A Spawn Gate without the method (or without the plugin): nothing was started. */
export const isUnsupported = (error: unknown) => rpcCode(error) === "unknown_method" || rpcCode(error) === "plugin_not_found" || rpcCode(error) === "plugin_unavailable";

/** The effective catalog for the bb project, read live: Work Board keeps no copy of a profile's provider, model or effort. */
export function listProfiles(bb: BbPluginApi, bbProjectId: string): Promise<ProfileList> {
  return bb.sdk.plugins.callRpc({ pluginId: SPAWN_GATE, method: "profiles.list.v1", input: { projectId: bbProjectId }, outputSchema: profileListSchema, signal: AbortSignal.timeout(READ_MS) });
}

export function readOutcome(bb: BbPluginApi, attemptId: string): Promise<SpawnOutcome> {
  return bb.sdk.plugins.callRpc({ pluginId: SPAWN_GATE, method: "staffing.outcome.v1", input: { attemptId }, outputSchema: spawnOutcomeSchema, signal: AbortSignal.timeout(READ_MS) });
}

export function startAttempt(bb: BbPluginApi, method: StartMethod, attemptId: string): Promise<SpawnOutcome> {
  return bb.sdk.plugins.callRpc({ pluginId: SPAWN_GATE, method, input: attemptInput.parse({ attemptId }), outputSchema: spawnOutcomeSchema, signal: AbortSignal.timeout(START_MS) });
}

/** Whether this Spawn Gate answers the staffing contract: a read of an attempt that cannot exist has no side effect. */
export async function probeContract(bb: BbPluginApi, bbProjectId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await readOutcome(bb, "probe");
    await listProfiles(bb, bbProjectId);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: isUnsupported(error) ? "this Spawn Gate does not provide the staffing contract yet; update it first" : `could not read Spawn Gate's staffing contract (${errorMessage(error)})` };
  }
}

const num = z.number().nullable().optional();
const limitsGet = z.object({ accounts: z.array(z.object({ providerId: z.string(), status: z.string(), stale: z.boolean().optional(), windows: z.array(z.object({
  id: z.string(), kind: z.string(), usedPercent: z.number(), elapsedShare: num, pace: num, forecastPercent: num, room: z.boolean().nullable().optional(),
}).passthrough()) }).passthrough()) }).passthrough();
const limitsHeavy = z.object({ heavyTarget: num, accounts: z.array(z.object({ windows: z.array(z.object({ usage: z.object({ heavyShare: num }).passthrough().nullable().optional() }).passthrough()) }).passthrough()) }).passthrough();

/** The bounded pace and heavy-share figures an author saw; unavailable data is recorded as unavailable, never as zero, and never as an error text. */
export async function observeQuota(bb: BbPluginApi): Promise<QuotaObservation> {
  const call = <T>(method: string, outputSchema: z.ZodType<T>) => bb.sdk.plugins.callRpc({ pluginId: "tokenomos", method, input: {}, outputSchema, signal: AbortSignal.timeout(READ_MS) });
  const [pace, heavy] = await Promise.allSettled([call("limits.get", limitsGet), call("limits", limitsHeavy)]);
  const observedAt = new Date().toISOString();
  if (pace.status === "rejected" && heavy.status === "rejected") return { unavailable: true, observedAt };
  const figures: Record<string, unknown> = {};
  if (pace.status === "fulfilled") {
    figures.accounts = pace.value.accounts.map((account) => ({
      providerId: account.providerId, status: account.status, stale: account.stale ?? false,
      windows: account.windows.map((window) => ({ id: window.id, kind: window.kind, usedPercent: window.usedPercent, elapsedShare: window.elapsedShare, pace: window.pace, forecastPercent: window.forecastPercent, room: window.room })),
    }));
  } else figures.paceUnavailable = true;
  if (heavy.status === "fulfilled") {
    const shares = heavy.value.accounts.flatMap((account) => account.windows.map((window) => window.usage?.heavyShare)).filter((share): share is number => typeof share === "number");
    figures.heavyTarget = heavy.value.heavyTarget ?? null;
    figures.heavyShare = shares.length ? Math.max(...shares) : null;
  } else figures.heavyUnavailable = true;
  return normalizeQuota({ source: "tokenomos", observedAt, figures }, observedAt);
}

/** True only when both figures were observed and the share is above the target. */
export function heavyShareExceeded(observation: QuotaObservation | null): boolean {
  if (!observation || !("figures" in observation)) return false;
  const { heavyShare, heavyTarget } = observation.figures;
  return typeof heavyShare === "number" && typeof heavyTarget === "number" && heavyShare > heavyTarget;
}

const costOutput = z.object({ cost: z.object({ usd: z.number().nullable(), partial: z.boolean() }).passthrough() }).passthrough();
/** The cost of the confirmed child (its own and its descendants'); `unavailable` when Tokenomos cannot say. */
export async function childCost(bb: BbPluginApi, threadId: string): Promise<{ usd: number | null; partial: boolean } | { unavailable: string }> {
  try {
    const { cost } = await bb.sdk.plugins.callRpc({ pluginId: "tokenomos", method: "costs.sum", input: { threadIds: [threadId], includeDescendants: true }, outputSchema: costOutput, signal: AbortSignal.timeout(READ_MS) });
    return { usd: cost.usd, partial: cost.partial };
  } catch (error) {
    return { unavailable: errorMessage(error) };
  }
}
