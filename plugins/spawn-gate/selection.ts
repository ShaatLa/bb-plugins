import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { localProvider } from "./model-families";

export interface SelectionCandidate {
  providerId: string;
  modelId: string;
  familyKey?: string;
  hostId?: string;
  route?: "direct" | "pooled";
  local?: { hostId: string; device: string };
  available?: boolean;
  /** The availability check did not answer in time: neither confirmed nor refused. */
  unanswered?: boolean;
}

const readiness = z.object({ ok: z.literal(true), data: z.object({ state: z.literal("ready"), reasonCode: z.null() }).strict() });
const number = z.number().finite().nonnegative();
const route = z.enum(["direct", "pooled"]);
const identity = { providerId: z.string().min(1), route };
const readyProvider = z.object({ ...identity, state: z.literal("ready"), score: z.number().finite().positive(), observedAt: number, validUntil: number }).strict();
const provider = z.discriminatedUnion("state", [
  readyProvider,
  z.object({ ...identity, state: z.literal("exhausted"), observedAt: number, validUntil: number, retryAt: number.nullable() }).strict(),
  z.object({ providerId: z.string().min(1), route: z.enum(["direct", "pooled", "unknown"]), state: z.literal("unknown"), reasonCode: z.enum(["route_unverified", "account_unverified", "incomplete_windows", "paid_keys_only", "no_usable_accounts", "source_unavailable"]) }).strict(),
]);
const preferredSchema = z.object({ version: z.literal(1), hostId: z.string().min(1), now: number,
  preferred: readyProvider.nullable(), providers: z.array(provider).max(64) }).strict();
type Advice = z.infer<typeof preferredSchema>;

export async function selectCandidate<T extends SelectionCandidate>(
  bb: BbPluginApi, candidates: T[], signal: AbortSignal, now = Date.now, _choose = Math.random,
  authorProviderId?: string,
) {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  const cloud = candidates.filter(c => c.available !== false && c.providerId !== localProvider && !c.local);
  const hosts = new Set(candidates.map(c => c.hostId).filter((h): h is string => !!h));
  const hostId = hosts.size === 1 && candidates.every(c => c.hostId && hosts.has(c.hostId)) ? [...hosts][0] : undefined;
  let discarded: "unavailable" | "timeout" | "invalid" | "expired" | undefined;
  const fetchAdvice = async (): Promise<Advice | undefined> => {
    if (!cloud.length || !hostId) { discarded = "unavailable"; return; }
    try {
      const response = await Promise.race([
        bb.sdk.plugins.callRpc({ pluginId: "tokenomos", method: "limits.preferred.v1", input: { hostId }, outputSchema: z.unknown(), signal: deadline }),
        new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true })),
      ]);
      const parsed = preferredSchema.safeParse(response);
      if (!parsed.success || parsed.data.hostId !== hostId ||
        new Set(parsed.data.providers.map(row => row.providerId)).size !== parsed.data.providers.length ||
        (parsed.data.preferred !== null && (parsed.data.providers[0]?.state !== "ready" || parsed.data.preferred.providerId !== parsed.data.providers[0].providerId || parsed.data.preferred.route !== parsed.data.providers[0].route || parsed.data.preferred.score !== parsed.data.providers[0].score || parsed.data.preferred.observedAt !== parsed.data.providers[0].observedAt || parsed.data.preferred.validUntil !== parsed.data.providers[0].validUntil))) {
        discarded = "invalid"; return;
      }
      return parsed.data;
    } catch {
      signal.throwIfAborted();
      discarded = deadline.aborted ? "timeout" : "unavailable";
    }
  };
  const checks = new Map<string, Promise<boolean>>();
  const localReady = (local: NonNullable<SelectionCandidate["local"]>) => {
    const key = JSON.stringify(local);
    let pending = checks.get(key);
    if (!pending) {
      pending = Promise.race([
        bb.sdk.plugins.callRpc({ pluginId: "slots", method: "localModelReadiness", input: local, outputSchema: readiness, signal: deadline })
          .then(response => readiness.safeParse(response).success, () => false),
        new Promise<boolean>(resolve => deadline.addEventListener("abort", () => resolve(false), { once: true })),
      ]);
      checks.set(key, pending);
    }
    return pending;
  };
  let [advice, ready] = await Promise.all([fetchAdvice(), Promise.all(candidates.map(c => c.local && (c.available !== false || c.unanswered) ? localReady(c.local) : false))]);
  signal.throwIfAborted();
  const evidenceAt = now();
  if (advice?.providers.some(row => row.state !== "unknown" && row.validUntil <= evidenceAt)) {
    advice = undefined; discarded = "expired";
  }
  const byProvider = new Map(advice?.providers.map(row => [row.providerId, row]) ?? []);
  const evidence = candidates.map((c, i) => {
    const row = byProvider.get(c.providerId);
    return { providerId: c.providerId, modelId: c.modelId, hostId: c.hostId ?? null, device: c.local?.device ?? null,
      localReady: ready[i], score: row?.state === "ready" ? row.score : null,
      scoreState: row?.state === "ready" ? "known" as const : "unknown" as const,
      observedAt: row && row.state !== "unknown" ? row.observedAt : null };
  });
  const indexes = candidates.map((_, i) => i);
  const confirmed = indexes.filter(i => candidates[i].available !== false &&
    (candidates[i].providerId !== localProvider && !candidates[i].local || ready[i]));
  // A slow answer is not a refusal. A local model still needs a free Slots device.
  const eligible = confirmed.length ? confirmed
    : indexes.filter(i => candidates[i].unanswered && (candidates[i].providerId !== localProvider && !candidates[i].local || ready[i]));
  const orderedCloud = eligible.filter(i => !ready[i]).sort((a, b) => {
    const order = advice?.providers.map(row => row.providerId) ?? [];
    const rank = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index; };
    return rank(candidates[a].providerId) - rank(candidates[b].providerId);
  });
  const local = eligible.filter(i => ready[i]);
  const nonAuthorReady = [...local, ...orderedCloud.filter(i => byProvider.get(candidates[i].providerId)?.state === "ready")]
    .filter(i => candidates[i].providerId !== authorProviderId);
  const authorReady = [...local, ...orderedCloud.filter(i => byProvider.get(candidates[i].providerId)?.state === "ready")]
    .filter(i => candidates[i].providerId === authorProviderId);
  const fallback = authorProviderId ? [...orderedCloud.filter(i => candidates[i].providerId !== authorProviderId),
    ...orderedCloud.filter(i => candidates[i].providerId === authorProviderId)] : orderedCloud;
  const ordered = authorProviderId ? [...nonAuthorReady, ...authorReady, ...fallback] : [...local, ...orderedCloud];
  const diagnostics = { hostId: hostId ?? null, returnedOrder: advice?.providers.map(row => row.providerId) ?? [],
    eligibleOrder: [...new Set(ordered)].map(i => candidates[i].providerId), discarded: discarded ?? null };
  if (!ordered.length) return { state: "held" as const, reasonCode: "capacity_unavailable" as const, evidenceAt, evidence, diagnostics };
  const index = ordered[0];
  return { state: "selected" as const, reasonCode: ready[index] ? "local_ready" as const : "provider_order" as const,
    candidate: candidates[index], evidenceAt, evidence, diagnostics };
}
