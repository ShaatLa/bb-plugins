import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import { tierName } from "./tiers";

const weekMs = 7 * 24 * 60 * 60 * 1000;
// Once 4% of the week has elapsed, a 1-point usage change moves pace by at most 0.25.
const minElapsedShare = 0.04;
const maxAgeMs = 60 * 60 * 1000;
export const defaultPaceThreshold = 1.25;

const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/);
const model = z.string().min(1).max(1000);
const candidate = z.object({ providerId, model: model.optional(), tier: tierName.optional(), reasoningLevel: model.optional() }).strict();
export const providerPolicy = z.object({
  eligible: z.array(candidate).min(1).max(16)
    .refine(items => new Set(items.map(item => item.providerId)).size === items.length, "List each eligible provider once"),
  reason: z.string().max(2000).optional(),
  orderedFallback: z.boolean().optional(),
  pinned: z.boolean().optional(),
}).strict();

const usageWindow = z.object({
  kind: z.string(), label: z.string(), usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(), model: z.string().nullable(),
});
const resources = z.object({ resources: z.array(z.object({
  id: z.string(), providerId, accountKey: z.string().nullish(),
  scope: z.object({ kind: z.string(), hostId: z.string().optional() }),
})) });
const measurement = z.object({
  accountKey: z.string().nullish(), observedAt: z.number().nullable(),
  usage: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), windows: z.array(usageWindow) }),
    z.object({ status: z.enum(["error", "not_installed", "unauthenticated", "expired"]) }),
  ]),
});
const tokenomosId = "tokenomos";
const poolId = "account-pool";
const observationSource = z.object({ pluginId: z.string(), resourceId: z.string() });
const nullableNumber = z.number().nonnegative().nullable();
const forecast = z.object({
  method: z.enum(["previous-window", "recent-spend", "window-average"]).nullable(),
  reason: z.enum(["exhausted", "no-reset", "too-early", "no-previous-window"]).nullable(),
});
const tokenomosLimits = z.object({
  version: z.literal(1),
  accounts: z.array(z.object({
    providerId, host: z.object({ id: z.string() }).nullable(),
    source: observationSource.nullable(), sources: z.array(observationSource),
    status: z.string(), observedAt: nullableNumber, stale: z.boolean(),
    windows: z.array(usageWindow.omit({ resetsAt: true }).extend({
      key: z.string(), resetsAt: nullableNumber, asOf: z.number().nonnegative(),
      elapsedShare: z.number().min(0).max(1).nullable(), forecastPercent: nullableNumber,
      pace: nullableNumber, room: z.boolean().nullable(), stale: z.boolean(), forecast,
    })),
  })),
});
type Limits = z.infer<typeof tokenomosLimits>;
type LimitWindow = Limits["accounts"][number]["windows"][number];
const poolRouting = z.object({ claude: z.boolean(), codex: z.boolean() });
const poolWindow = z.object({
  utilization: z.number().nonnegative().nullable(), resetAt: z.number().nullable(),
  observedAt: z.number(), status: z.string().nullable(),
});
const poolStatus = z.object({
  accepting: z.boolean(), routing: poolRouting,
  parent: z.object({ mode: z.string(), availability: poolRouting }).nullable(),
  accounts: z.array(z.object({
    id: z.string().optional(), provider: z.string(), enabled: z.boolean(), status: z.string(),
    limitWindows: z.array(poolWindow.extend({ windowMinutes: z.number().nullable() })),
    familyWeekly: z.record(z.string(), poolWindow.nullable()),
  })),
});
export const paceFallback = z.object({
  fromProviderId: providerId, toProviderId: providerId, pace: z.number(), threshold: z.number(),
});
export const paceOverride = z.object({
  providerId, pace: z.number(), threshold: z.number(), reason: z.string().min(1).max(2000),
});
export const paceNotice = z.object({
  providerId, pace: z.number(), threshold: z.number(),
  reasonCode: z.enum(["no_eligible_alternative", "no_alternative_with_room"]),
});
export const paceSource = z.object({
  providerId, sourceKind: z.enum([tokenomosId, poolId, "provider"]),
});
export const paceReport = z.object({
  override: paceOverride.optional(),
  fallback: paceFallback.optional(),
  notice: paceNotice.optional(),
  threshold: z.number(),
  overridden: z.boolean(),
  providers: z.array(z.object({
    ...paceSource.partial({ sourceKind: true }).shape,
    source: z.string().nullable(), window: z.string().nullable(),
    forecastPercent: nullableNumber.optional(), forecast: forecast.optional(),
    usedPercent: z.number().nullable(), elapsedShare: z.number().nullable(), pace: z.number().nullable(),
  })),
});

type Report = z.infer<typeof paceReport>;
type Candidate = z.infer<typeof candidate>;
type Window = z.infer<typeof usageWindow>;
type PaceWindow = { label: string; usedPercent: number; resetAt: number; observedAt: number };

function unknownReading(item: Candidate, source: string | null) {
  const row: Report["providers"][number] = {
    providerId: item.providerId, source, window: null, usedPercent: null, elapsedShare: null, pace: null,
  };
  return { row, room: false, peak: null as number | null };
}

function score(item: Candidate, source: string, weekly: PaceWindow[]) {
  const unknown = unknownReading(item, source);
  const sourceKind: z.infer<typeof paceSource>["sourceKind"] = source === poolId ? poolId : "provider";
  const now = Date.now();
  const rows = weekly.flatMap(({ label, usedPercent, resetAt, observedAt }) => {
    const elapsedMs = weekMs - (resetAt - observedAt);
    if (observedAt > now || now - observedAt > maxAgeMs || !Number.isFinite(elapsedMs) ||
      !Number.isFinite(usedPercent) || resetAt <= now || elapsedMs < 0) return [];
    const elapsedShare = elapsedMs / weekMs;
    const pace = elapsedShare < minElapsedShare ? null : usedPercent / 100 / elapsedShare;
    return [{
      ...unknown.row, sourceKind,
      window: label, usedPercent, elapsedShare, pace,
    }];
  }).sort((a, b) => (b.pace ?? -1) - (a.pace ?? -1) || b.usedPercent - a.usedPercent);
  const row = rows[0];
  if (!row) return unknown;
  const room = rows.length === weekly.length && rows.every(window =>
    window.usedPercent < 100 && (window.pace === null ? window.usedPercent < minElapsedShare * 100 : window.pace < 1));
  // The highest confirmed share used, for a quota limit; the row keeps the highest-pace window.
  return { row, room, peak: Math.max(...rows.map(window => window.usedPercent)) };
}

function tokenomosReading(item: Candidate, limits: Limits | null, hostId: string | undefined,
  pluginId: string, resourceId: string, windowsFor: (windows: LimitWindow[]) => LimitWindow[]) {
  if (!limits || !hostId) return;
  const accounts = limits.accounts.filter(account => account.providerId === item.providerId &&
    (!account.host || account.host.id === hostId) &&
    account.sources.some(source => source.pluginId === pluginId && source.resourceId === resourceId));
  if (accounts.length !== 1) return;
  const [account] = accounts;
  const { observedAt, source } = account;
  const now = Date.now();
  if (account.status !== "ok" || account.stale || !source || observedAt === null ||
    observedAt > now || now - observedAt > maxAgeMs ||
    !account.sources.some(item => item.pluginId === source.pluginId && item.resourceId === source.resourceId)) return;
  const windows = windowsFor(account.windows);
  if (!windows.length || new Set(windows.map(window => window.key)).size !== windows.length ||
    windows.some(window => window.stale || window.asOf !== observedAt ||
      window.resetsAt === null || window.resetsAt <= now || window.elapsedShare === null)) return;
  const [window] = windows.sort((a, b) => (b.pace ?? -1) - (a.pace ?? -1) || b.usedPercent - a.usedPercent);
  const row: Report["providers"][number] = {
    providerId: item.providerId, source: tokenomosId, sourceKind: tokenomosId, window: window.label,
    usedPercent: window.usedPercent, elapsedShare: window.elapsedShare, pace: window.pace,
    forecastPercent: window.forecastPercent, forecast: window.forecast,
  };
  return { row, room: windows.every(window => window.room === true && window.pace !== null && window.usedPercent < 100), peak: Math.max(...windows.map(window => window.usedPercent)) };
}

function pooledReading(item: Candidate, pool: z.infer<typeof poolStatus>, limits: Limits | null, hostId: string | undefined) {
  const provider = item.providerId === "claude-code" ? "claude" : item.providerId;
  if ((provider !== "claude" && provider !== "codex") || !pool.routing[provider]) return;
  // A nested server's local accounts do not describe the parent pool.
  if (pool.parent?.mode === "proxy") {
    return pool.parent.availability[provider] ? unknownReading(item, poolId) : undefined;
  }
  const accounts = pool.accounts.filter(account => account.provider === provider && account.enabled);
  if (!accounts.length) return;
  const unknown = unknownReading(item, poolId);
  if (!pool.accepting) return unknown;
  const now = Date.now();
  const model = (item.model ?? "").toLowerCase();
  const family = ["fable", "sonnet", "opus", "haiku"].find(name => model.includes(name)) ?? "other";
  const readings = accounts.flatMap(account => {
    if (account.status !== "ready") return [];
    const familyWindow = provider === "claude" ? account.familyWeekly[family] : null;
    const activeWindows = familyWindow ? [...account.limitWindows, familyWindow] : account.limitWindows;
    if (activeWindows.some(window => (window.resetAt === null || window.resetAt > now) &&
      (window.status?.toLowerCase() === "rejected" || (window.utilization ?? 0) >= 1))) return [];
    const weekly = account.limitWindows.filter(window => window.windowMinutes === 10_080)
      .map(window => ({ ...window, label: "Weekly limit" }));
    const windows = familyWindow ? [...weekly, { ...familyWindow, label: `Weekly · ${family}` }] : weekly;
    const tokenomos = account.id && tokenomosReading(item, limits, hostId, poolId, account.id, all => {
      const general = all.filter(window => window.kind === "weekly" && window.model === null && !window.key.startsWith("weekly:"));
      const scoped = provider === "claude" ? all.filter(window => window.kind === "weekly" && window.key === `weekly:${family}`) : [];
      return general.length < weekly.length || (familyWindow && !scoped.length) ? [] : [...general, ...scoped];
    });
    if (tokenomos) return [tokenomos];
    return [score(item, poolId, windows.map(window => ({
      label: window.label, usedPercent: (window.utilization ?? NaN) * 100,
      observedAt: window.observedAt, resetAt: window.resetAt ?? NaN,
    })))];
  }).sort((a, b) => (a.row.pace ?? Infinity) - (b.row.pace ?? Infinity) ||
    Number(b.row.elapsedShare !== null) - Number(a.row.elapsedShare !== null));
  return readings.find(reading => reading.room) ?? readings[0] ?? unknown;
}

function applies(window: Pick<Window, "kind" | "label" | "model">, { providerId, model }: Candidate) {
  if (providerId === "antigravity") {
    // Antigravity publishes these weekly buckets as custom windows to preserve its labels.
    return window.label === (/argon/i.test(model ?? "") ? "7d · Argon" : "7d");
  }
  if (window.kind !== "weekly") return false;
  if (!window.model) return true;
  const family = window.model.toLowerCase();
  const normalized = model?.toLowerCase();
  return normalized === family || normalized?.split(/[-_.\s]+/).includes(family);
}

async function sample(bb: BbPluginApi, item: Candidate, hostId: string | undefined, source: string | null, limits: Limits | null, signal: AbortSignal) {
  const unknown = unknownReading(item, source);
  if (!hostId || !source) return unknown;
  try {
    const inventory = await bb.sdk.plugins.callRpc({ pluginId: source, method: "provider-usage.v1.listResources", input: {}, outputSchema: resources, signal });
    const matches = inventory.resources.filter(resource => resource.providerId === item.providerId &&
      (resource.scope.kind === "shared" || resource.scope.kind === "host" && resource.scope.hostId === hostId));
    if (matches.length !== 1) return unknown;
    const [resource] = matches;
    const tokenomos = tokenomosReading(item, limits, hostId, source, resource.id,
      windows => windows.filter(window => applies({ ...window, label: window.key }, item)));
    if (tokenomos) return tokenomos;
    const reading = await bb.sdk.plugins.callRpc({ pluginId: source, method: "provider-usage.v1.getResource",
      input: { resourceId: resource.id, refresh: false }, outputSchema: measurement, signal });
    const { observedAt } = reading;
    if (reading.usage.status !== "ok" || observedAt === null ||
      resource.accountKey && reading.accountKey && resource.accountKey !== reading.accountKey) return unknown;
    return score(item, source, reading.usage.windows.filter(window => applies(window, item))
      .map(window => ({ ...window, resetAt: Date.parse(window.resetsAt ?? ""), observedAt })));
  } catch {
    return unknown;
  }
}

export async function assessPace(bb: BbPluginApi, policy: z.infer<typeof providerPolicy>, selected: Candidate,
  hostId: string | undefined, threshold: number, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const [sources, pool, limits] = await Promise.all([
    hostId ? bb.sdk.providers.list({ hostId, capability: "usage" }).catch(() => []) : [],
    hostId && policy.eligible.some(item => item.providerId === "codex" || item.providerId === "claude-code")
      ? bb.sdk.plugins.callRpc({ pluginId: poolId, method: "status.get", input: null, outputSchema: poolStatus, signal: deadline })
        .catch(() => null)
      : null,
    hostId ? bb.sdk.plugins.callRpc({
      pluginId: tokenomosId, method: "limits.get", input: { hostId }, outputSchema: tokenomosLimits,
      signal: AbortSignal.any([deadline, AbortSignal.timeout(3000)]),
    }).catch(() => null) : null,
  ]);
  const readings = await Promise.all(policy.eligible.map(async candidate => {
    const item = candidate.providerId === selected.providerId ? selected : candidate;
    const source = sources.find(source => source.id === item.providerId)?.pluginId ?? null;
    const reading = (source && pool ? pooledReading(item, pool, limits, hostId) : undefined) ?? await sample(bb, item, hostId, source, limits, deadline);
    return { ...reading, candidate };
  }));
  const peaks = Object.fromEntries(readings.map(({ row, peak }) => [row.providerId, peak]));
  const providers = readings.map(({ row }) => row);
  const pace = providers.find(row => row.providerId === selected.providerId)?.pace;
  const alternatives = readings.filter(({ row }) => row.providerId !== selected.providerId);
  const withRoom = alternatives.filter(({ row, room }) => room && (row.pace === null || row.pace < threshold));
  const ordered = policy.orderedFallback && alternatives.length > 0;
  const report: Report = { threshold, providers, overridden: false };
  const summary = providers.map(row => {
    let pace = row.pace?.toFixed(2) ?? "unknown";
    if (row.sourceKind === tokenomosId && row.pace === null && row.forecast?.reason) {
      pace = `unknown forecast: ${row.forecast.reason}`;
    } else if (row.sourceKind !== tokenomosId && row.pace === null && row.usedPercent !== null && row.elapsedShare !== null) {
      pace = `too early to measure: ${row.usedPercent}% used after ${(100 * row.elapsedShare).toFixed(2)}% of the window`;
    }
    const projection = row.forecastPercent == null ? "" : `; ${row.forecastPercent.toFixed(1)}% forecast at reset`;
    const source = row.sourceKind === "provider" ? `provider · ${row.source}` : row.source;
    return `${row.providerId}: ${pace}${projection} (${source ?? "no usage source"}${row.window ? ` · ${row.window}` : ""})`;
  }).join("; ");
  if (pace == null || pace < threshold) return { report, summary, peaks };
  if (!policy.pinned && !ordered && !withRoom.length) {
    report.notice = { providerId: selected.providerId, pace, threshold,
      reasonCode: alternatives.length ? "no_alternative_with_room" : "no_eligible_alternative" };
    return { report, summary, peaks };
  }
  const reason = policy.reason?.trim();
  if (reason) {
    report.overridden = true;
    if (policy.pinned) report.override = { providerId: selected.providerId, pace, threshold, reason };
    return { report, summary, peaks };
  }
  if (policy.pinned) {
    throw new StartRefusal("over_pace", `Pinned provider ${selected.providerId} meets or exceeds pace ${threshold.toFixed(2)}. Give an explicit reason in the launch request. ${summary}`);
  }

  if (ordered) {
    const next = withRoom[0];
    if (next) {
      const fallback = next.candidate;
      report.fallback = { fromProviderId: selected.providerId, toProviderId: fallback.providerId, pace, threshold };
      return { report, summary, fallback, peaks };
    }
    const skipped = alternatives.map(({ row }) => {
      const reason = row.elapsedShare === null ? "no usable reading (including stale usage)"
        : row.pace !== null && row.pace >= threshold ? "at or above the pace threshold" : "insufficient quota room";
      return `${row.providerId}: ${reason}`;
    }).join("; ");
    throw new StartRefusal("over_pace", `Provider pace meets or exceeds ${threshold.toFixed(2)} for ${selected.providerId}. No eligible alternative has room (${skipped}). Give an explicit reason in the launch request. ${summary}`);
  }

  const alternate = withRoom.sort((a, b) => (a.row.pace ?? Infinity) - (b.row.pace ?? Infinity))[0].row.providerId;
  throw new StartRefusal("over_pace", `Provider pace meets or exceeds ${threshold.toFixed(2)} for ${selected.providerId} while ${alternate} has room. Use ${alternate} or give an explicit reason in the launch request. ${summary}`);
}
