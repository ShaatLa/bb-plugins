import { sharePercentages } from "../shared/active-limit.js";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged } from "../api";
import { refusePluginWrite } from "../config/manager-settings";
import { autoStartCandidate } from "../queue/auto-dispatch";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { hasReadyHead } from "../queue/start-queue";
import { AUTO_LIMIT_KEYS, AUTO_LIMIT_PAUSE_MS, type AutoLimitKey } from "../shared/active-limit";
import { errorMessage } from "../shared/errors";
import { writeActiveCardLimit } from ".";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { AUTO_LIMIT_PATH, getAutoLimit, getLimit, recordAudit, saveAutoChange, saveAutoSettings, type AutoLimit } from "./store";

// The automatic active-card limit: Work Board moves a project's limit by one step, inside the owner's bounds, from the Tokenomos forecast of the
// subscriptions and the project's share of the spend. It only changes the limit: admission never asks Tokenomos, and nothing running is stopped.

const TOKENOMOS = "tokenomos";
const READ_TIMEOUT_MS = 10_000;
/** Above this forecast (percent of the subscriptions spent by their reset) the limit goes down; below `RAISE_BELOW` it goes up. */
const LOWER_ABOVE = 100;
const RAISE_BELOW = 90;

const sharesSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), projects: z.array(z.object({ projectId: z.string(), percent: z.number() })) }),
  z.object({ state: z.literal("unknown"), reasonCode: z.string() }),
]);
/** The part of Tokenomos `limits.forecast.v1` that is read here. */
const forecastSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), forecastPercent: z.number(), shares: sharesSchema, usualShares: sharesSchema }),
  z.object({ state: z.literal("unknown"), reasonCode: z.string() }),
]);
type Forecast = z.infer<typeof forecastSchema>;

const sameSettings = (a: AutoLimit, b: AutoLimit) => a.auto === b.auto && a.min === b.min && a.max === b.max && a.change?.at === b.change?.at;

/**
 * Writes one setting of the automatic limit. With the mode on and both bounds set, a limit outside them (Off counts as above the upper one) is
 * moved inside by the same write: the settings change and the move are saved together or not at all.
 */
export async function writeAutoLimitSetting(bb: BbPluginApi, store: TasksApiStore, { projectId, key, value }: { projectId: string; key: AutoLimitKey; value: unknown }, authorize?: () => string): Promise<{ status: "saved" | "refused"; message?: string }> {
  const db = bb.storage.database();
  const before = getAutoLimit(db, projectId);
  const next: AutoLimit = { ...before, [AUTO_LIMIT_KEYS[key]]: key === "activeCardLimitAuto" ? value === "on" : value };
  if (next.min !== null && next.max !== null && next.min > next.max) {
    const message = `The lower bound ${next.min} is above the upper bound ${next.max}.`;
    if (authorize) throw new Error(message);
    return { status: "refused", message };
  }
  const { limit, revision } = getLimit(db, projectId);
  const target = next.auto && next.min !== null && next.max !== null ? Math.min(next.max, Math.max(next.min, limit ?? next.max)) : limit;
  const save = () => saveAutoSettings(db, projectId, next);
  if (target === limit) {
    store.transaction(() => { authorize?.(); save(); });
    publishProjectsChanged(bb, projectId);
    return { status: "saved" };
  }
  const written = await writeActiveCardLimit(bb, store, { projectId, limit: target, expectedRevision: revision }, authorize, { current: () => sameSettings(getAutoLimit(db, projectId), before), save });
  return written.status === "saved" ? { status: "saved" } : { status: "refused", ...("message" in written ? { message: written.message } : {}) };
}

export function autoLimitHandlers(bb: BbPluginApi, store: TasksApiStore) {
  return {
    /** The owner's write from the settings page or the top bar. */
    async updateActiveCardAuto(input: { projectId: string; key: AutoLimitKey; value: unknown }, context?: ExperimentalPluginRpcHandlerContext) {
      if (!store.tasks.getProject(input.projectId)) throw new Error(`Project not found: ${input.projectId}`);
      refusePluginWrite(context, { [input.key]: input.value });
      const mode = input.key === "activeCardLimitAuto";
      if (mode !== (input.value === "on" || input.value === "off")) throw new Error(mode ? `${input.key} is on or off` : `${input.key} is a whole number, or null`);
      return writeAutoLimitSetting(bb, store, input);
    },
  };
}

/** Whether one more slot would be used now: every slot is taken (above the limit, one more frees nothing) and a queued card could start. */
async function anotherSlotUsable(bb: BbPluginApi, store: TasksApiStore, projectId: string, limit: number): Promise<boolean> {
  const { facts, verified } = await readWorkFacts(bb, store, projectId);
  const occupancy = computeOccupancy(bb.storage.database(), projectId, facts, verified);
  if (!occupancy.verified || occupancy.count !== limit) return false;
  return autoDispatchEnabled(bb.storage.database(), projectId) ? autoStartCandidate(bb, store, projectId, limit + 1) : hasReadyHead(bb, projectId, store, limit + 1);
}

async function adjust(bb: BbPluginApi, store: TasksApiStore, projectId: string, forecast: Forecast | { state: "failed"; error: string }, nowMs: number): Promise<void> {
  const db = bb.storage.database();
  const settings = getAutoLimit(db, projectId);
  const { limit, revision } = getLimit(db, projectId);
  if (!settings.auto || settings.min === null || settings.max === null || limit === null) return;
  /** Why the limit stays, in the admission log: written when the reason differs from the last one. */
  const unchanged = (reason: string, why: string) => {
    if (recordAudit(db, { projectId, path: AUTO_LIMIT_PATH, actor: "Work Board", outcome: "held", occupancy: null, limit, cause: `limit unchanged: ${why}`, dedupe: reason })) publishProjectsChanged(bb, projectId);
  };
  if (forecast.state === "failed") return unchanged("tokenomos", `Tokenomos is not installed or did not answer (${forecast.error})`);
  if (forecast.state !== "known") return unchanged(`forecast:${forecast.reasonCode}`, `Tokenomos has no forecast (${forecast.reasonCode})`);
  const { shares, usualShares, forecastPercent } = forecast;
  if (shares.state !== "known") return unchanged(`shares:${shares.reasonCode}`, `Tokenomos has no shares of the last 7 days (${shares.reasonCode})`);
  if (usualShares.state !== "known") return unchanged(`usual:${usualShares.reasonCode}`, `Tokenomos has no usual shares (${usualShares.reasonCode})`);
  const linked = store.tasks.getProject(projectId)?.linkedBbProjectId;
  if (!linked) return unchanged("unlinked", "the project is not linked to a bb project");
  const usual = usualShares.projects.find((entry) => entry.projectId === linked)?.percent;
  if (usual === undefined) return unchanged("no-history", "the project has no spend history yet");
  const share = shares.projects.find((entry) => entry.projectId === linked)?.percent ?? 0;
  if (settings.change && nowMs - Date.parse(settings.change.at) < AUTO_LIMIT_PAUSE_MS) return;
  const step = forecastPercent > LOWER_ABOVE && share > usual && limit > settings.min ? -1
    : forecastPercent < RAISE_BELOW && share <= usual && limit < settings.max ? 1 : 0;
  if (!step || (step > 0 && !(await anotherSlotUsable(bb, store, projectId, limit)))) return;
  const change = { at: new Date(nowMs).toISOString(), from: limit, to: limit + step, forecast: forecastPercent, share, usual };
  const [shareText, usualText] = sharePercentages(share, usual);
  const written = await writeActiveCardLimit(bb, store, { projectId, limit: change.to, expectedRevision: revision }, undefined, {
    step: { cause: `forecast ${Math.round(forecastPercent)}%, share of the last 7 days ${shareText}, usual ${usualText}` },
    // A settings change or another step made while the host was read drops this one.
    current: () => sameSettings(getAutoLimit(db, projectId), settings),
    save: () => saveAutoChange(db, projectId, change),
  });
  if (written.status === "refused") unchanged("refused", written.message);
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();
/** Looks at every project whose limit is automatic and has both bounds. One pass at a time; failures are logged. */
export function sweepAutoLimits(bb: BbPluginApi, store: TasksApiStore, nowMs: () => number = Date.now): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    const projects = db.prepare<[], { project_id: string }>("SELECT project_id FROM project_auto_limits WHERE auto=1 AND min IS NOT NULL AND max IS NOT NULL").all();
    if (!projects.length) return;
    const forecast = await bb.sdk.plugins.callRpc({ pluginId: TOKENOMOS, method: "limits.forecast.v1", input: {}, outputSchema: forecastSchema, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
      .then((answer) => forecastSchema.parse(answer))
      .catch((error: unknown) => ({ state: "failed" as const, error: errorMessage(error).slice(0, 200) }));
    for (const { project_id: projectId } of projects) {
      try { await adjust(bb, store, projectId, forecast, nowMs()); }
      catch (error) { bb.log.warn(`Automatic active-card limit of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
  }).catch((error: unknown) => bb.log.warn(`Automatic active-card limit sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
