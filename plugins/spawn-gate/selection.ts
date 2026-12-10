import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export interface SelectionCandidate {
  providerId: string;
  modelId: string;
  familyKey?: string;
  hostId?: string;
  route?: "direct" | "pooled";
  local?: { hostId: string; device: string };
  available?: boolean;
}

const readiness = z.object({
  ok: z.literal(true),
  data: z.object({ state: z.literal("ready"), reasonCode: z.null() }).strict(),
});
const identity = z.object({
  hostId: z.string(),
  providerId: z.string(),
  modelId: z.string(),
  familyKey: z.string().optional(),
  route: z.enum(["direct", "pooled"]),
});
const knownRoom = identity.extend({
  state: z.literal("known"),
  score: z.number().nonnegative(),
  reasonCode: z.null(),
  observedAt: z.number().nonnegative(),
  validUntil: z.number().nonnegative(),
  coverage: z.object({ usable: z.number().int().positive(), measured: z.number().int().positive(),
    paidKeys: z.number().int().nonnegative().nullable() }).refine(row => row.measured <= row.usable),
  windows: z.array(z.object({ key: z.string().min(1), accountId: z.string().min(1),
    usedPercent: z.number().nonnegative(), observedAt: z.number().nonnegative(),
    resetsAt: z.number().nonnegative(), lengthMs: z.number().positive() })).min(1),
});
const roomResult = z.object({
  version: z.literal(1),
  roomScores: z.array(z.unknown()).max(32),
});

type RoomIdentity = z.infer<typeof identity>;
const scoreKey = (row: RoomIdentity) =>
  JSON.stringify([row.hostId, row.providerId, row.modelId, row.familyKey ?? null, row.route]);

function roomIdentity(candidate: SelectionCandidate): RoomIdentity | null {
  const { hostId, route, providerId, modelId, familyKey } = candidate;
  if (!hostId || !route || candidate.local || candidate.available === false) return null;
  return { hostId, route, providerId, modelId, ...(familyKey === undefined ? {} : { familyKey }) };
}

async function rooms(bb: BbPluginApi, candidates: SelectionCandidate[], signal: AbortSignal) {
  const byHost = new Map<string, Map<string, RoomIdentity>>();
  for (const candidate of candidates) {
    const row = roomIdentity(candidate);
    if (!row) continue;
    const queries = byHost.get(row.hostId) ?? new Map<string, RoomIdentity>();
    queries.set(scoreKey(row), row);
    byHost.set(row.hostId, queries);
  }
  const scores = new Map<string, z.infer<typeof knownRoom>>();
  await Promise.all([...byHost].map(async ([hostId, rows]) => {
    const queries = [...rows.values()];
    for (let offset = 0; offset < queries.length; offset += 32) {
      const roomFor = queries.slice(offset, offset + 32).map(({ hostId: _, ...query }) => query);
      const response = await bb.sdk.plugins.callRpc({
        pluginId: "tokenomos", method: "limits.get", input: { hostId, roomFor },
        outputSchema: roomResult, signal,
      }).catch(() => null);
      const parsed = roomResult.safeParse(response);
      if (!parsed.success) continue;
      const expected = new Set(roomFor.map(query => scoreKey({ hostId, ...query })));
      const seen = new Set<string>();
      for (const raw of parsed.data.roomScores) {
        const echo = identity.safeParse(raw);
        if (!echo.success) continue;
        const key = scoreKey(echo.data);
        if (!expected.has(key)) continue;
        if (seen.has(key)) {
          scores.delete(key);
          continue;
        }
        seen.add(key);
        const reading = knownRoom.safeParse(raw);
        if (reading.success) scores.set(key, reading.data);
      }
    }
  }));
  return scores;
}

export async function selectCandidate<T extends SelectionCandidate>(
  bb: BbPluginApi, candidates: T[], signal: AbortSignal, now = Date.now, choose = Math.random,
  authorProviderId?: string,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  const checks = new Map<string, Promise<boolean>>();
  const localReady = (local: NonNullable<SelectionCandidate["local"]>) => {
    const key = JSON.stringify([local.hostId, local.device]);
    const previous = checks.get(key);
    if (previous) return previous;
    const pending = bb.sdk.plugins.callRpc({
      pluginId: "slots", method: "localModelReadiness", input: local,
      outputSchema: readiness, signal: deadline,
    }).then(response => readiness.safeParse(response).success, () => false);
    checks.set(key, pending);
    return pending;
  };
  const [scores, ready] = await Promise.all([
    rooms(bb, candidates, deadline),
    Promise.all(candidates.map(candidate => candidate.local && candidate.available !== false ? localReady(candidate.local) : false)),
  ]);
  signal.throwIfAborted();
  const evidenceAt = now();
  const evidence = candidates.map((candidate, index) => {
    const query = roomIdentity(candidate);
    const reading = query ? scores.get(scoreKey(query)) : undefined;
    const verified = reading && reading.observedAt <= evidenceAt &&
      evidenceAt < reading.validUntil && reading.windows.every(window =>
        window.observedAt <= evidenceAt && evidenceAt < window.resetsAt) ? reading : undefined;
    return {
      providerId: candidate.providerId, modelId: candidate.modelId,
      hostId: candidate.hostId ?? null, device: candidate.local?.device ?? null,
      localReady: ready[index], score: verified?.score ?? null,
      scoreState: verified ? "known" as const : "unknown" as const,
      observedAt: verified?.observedAt ?? null,
    };
  });

  const indices = candidates.map((_, index) => index);
  const readyIndices = indices.filter(index => ready[index] || (evidence[index].score ?? 0) > 0);
  const otherReady = readyIndices.filter(index => candidates[index].providerId !== authorProviderId);
  const pool = otherReady.length ? otherReady : readyIndices;
  const local = pool.filter(index => ready[index]);
  const best = Math.max(0, ...pool.map(index => evidence[index].score ?? 0));
  const winners = local.length ? local : pool.filter(index => best > 0 && evidence[index].score === best);
  if (!winners.length) return { state: "held" as const, reasonCode: "quota_unavailable" as const, evidenceAt, evidence };
  const index = winners.length === 1 ? winners[0] : winners[Math.floor(choose() * winners.length)];
  return {
    state: "selected" as const, reasonCode: local.length ? "local_ready" as const : "quota_room" as const,
    candidate: candidates[index], evidenceAt, evidence,
  };
}
