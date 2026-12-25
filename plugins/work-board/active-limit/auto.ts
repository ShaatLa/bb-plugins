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
import { LOWER_ABOVE, RAISE_BELOW, SLOTS_STEP_MS, slotsReason, subscriptionsReason, type Figures } from "./reasons";
import { CUT_QUEUE, HOLD_QUEUE, readSlotsQueue, type SlotsQueue } from "./slots-queue";
import { AUTO_LIMIT_PATH, getAutoLimit, getLimit, recordAudit, saveAutoChange, saveAutoCheck, saveAutoSettings, saveSlotsCut, type AutoLimit } from "./store";

// The automatic active-card limit, inside the owner's bounds: what the subscriptions allow (moved by one step from the Tokenomos forecast and the
// project's share of the spend) minus what the Slots queue takes off. It only changes the limit: admission never asks either plugin, and nothing
// running is stopped.

const TOKENOMOS = "tokenomos";
const READ_TIMEOUT_MS = 10_000;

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

const sameSettings = (a: AutoLimit, b: AutoLimit) => a.auto === b.auto && a.min === b.min && a.max === b.max && a.change?.at === b.change?.at && a.slotsCut === b.slotsCut;

/**
 * Writes one setting of the automatic limit. With the mode on and both bounds set, what the subscriptions allow (Off counts as above the upper
 * bound) is moved inside them by the same write, and the Slots reduction is cut to what still fits: the settings change and the move are saved
 * together or not at all. Otherwise nothing is taken off any more and the number stays as it was shown.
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
  let target = limit, slotsCut = 0;
  if (next.auto && next.min !== null && next.max !== null) {
    const subscriptions = Math.min(next.max, Math.max(next.min, limit === null ? next.max : limit + before.slotsCut));
    slotsCut = Math.min(before.slotsCut, subscriptions - next.min);
    target = subscriptions - slotsCut;
  }
  const save = () => saveAutoSettings(db, projectId, { ...next, slotsCut });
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

function readFigures(store: TasksApiStore, projectId: string, forecast: Forecast | { state: "failed"; error: string }): Figures {
  const none = (reason: string, why: string) => ({ reason, why });
  if (forecast.state === "failed") return none("tokenomos", `Tokenomos is not installed or did not answer (${forecast.error})`);
  if (forecast.state !== "known") return none(`forecast:${forecast.reasonCode}`, `Tokenomos has no forecast (${forecast.reasonCode})`);
  const { shares, usualShares, forecastPercent } = forecast;
  if (shares.state !== "known") return none(`shares:${shares.reasonCode}`, `Tokenomos has no shares of the last 7 days (${shares.reasonCode})`);
  if (usualShares.state !== "known") return none(`usual:${usualShares.reasonCode}`, `Tokenomos has no usual shares (${usualShares.reasonCode})`);
  const linked = store.tasks.getProject(projectId)?.linkedBbProjectId;
  if (!linked) return none("unlinked", "the project is not linked to a bb project");
  const usual = usualShares.projects.find((entry) => entry.projectId === linked)?.percent;
  if (usual === undefined) return none("no-history", "the project has no spend history yet");
  return { forecast: forecastPercent, share: shares.projects.find((entry) => entry.projectId === linked)?.percent ?? 0, usual };
}

/** Makes at most one step for a project, the first that is due, and saves what the screen says about the limit after it. */
async function adjust(bb: BbPluginApi, store: TasksApiStore, projectId: string, forecast: Forecast | { state: "failed"; error: string }, queue: SlotsQueue, nowMs: number): Promise<void> {
  const db = bb.storage.database();
  const settings = getAutoLimit(db, projectId);
  const { limit, revision } = getLimit(db, projectId);
  const { min, max, slotsCut } = settings;
  if (!settings.auto || min === null || max === null || limit === null) return;
  const subscriptions = limit + slotsCut;
  const at = new Date(nowMs).toISOString();
  /** Why the limit stays, in the admission log: written when the reason differs from the last one. */
  const unchanged = (reason: string, why: string, what = "limit") => {
    if (recordAudit(db, { projectId, path: AUTO_LIMIT_PATH, actor: "Work Board", outcome: "held", occupancy: null, limit, cause: `${what} unchanged: ${why}`, dedupe: reason })) publishProjectsChanged(bb, projectId);
  };
  const figures = readFigures(store, projectId, forecast);
  if ("why" in figures) unchanged(figures.reason, figures.why, "subscriptions' allowance");
  /** The settings and the revision this pass's own step left; the check is saved only while both still stand. */
  const left = { settings, revision };
  const write = async (to: number, cause: string, save: () => void) => {
    const written = await writeActiveCardLimit(bb, store, { projectId, limit: to, expectedRevision: revision }, undefined, {
      step: { cause },
      // A settings change or another step made while the host was read drops this one.
      current: () => sameSettings(getAutoLimit(db, projectId), settings),
      save: () => { save(); left.settings = getAutoLimit(db, projectId); },
    });
    if (written.status === "saved") left.revision = written.revision;
    if (written.status === "refused") { unchanged("refused", written.message); return written.message; }
    return undefined;
  };
  const waited = (last: string | null) => last === null || nowMs - Date.parse(last) >= SLOTS_STEP_MS;
  const paused = settings.change !== null && nowMs - Date.parse(settings.change.at) < AUTO_LIMIT_PAUSE_MS;
  const queueCause = queue.state === "known" ? `Slots queue ${queue.mean.toFixed(1)} on average over the last hour` : "";
  const forecastCause = () => {
    if ("why" in figures) return "";
    const [shareText, usualText] = sharePercentages(figures.share, figures.usual);
    return `forecast ${Math.round(figures.forecast)}%, share of the last 7 days ${shareText}, usual ${usualText}`;
  };
  let slotsRefused: string | undefined, raiseRefused: string | undefined, noCardWaiting = false, returnedLast = false;

  const step = async () => {
    // 1. Without Slots only the subscriptions decide: the whole reduction comes off in one write.
    if (queue.state === "absent" && slotsCut > 0) {
      slotsRefused = await write(subscriptions, "Slots is not installed or is turned off", () => saveSlotsCut(db, projectId, 0));
      if (slotsRefused === undefined) { returnedLast = true; return; }
    }
    // 2. The subscriptions go down, even where the limit in force is already at the lower bound.
    if (!("why" in figures) && !paused && figures.forecast > LOWER_ABOVE && figures.share > figures.usual && subscriptions > min) {
      const next = subscriptions - 1, cut = Math.min(slotsCut, next - min), to = next - cut;
      // Without a reading the reduction stays, so a decrease that would take some of it back waits.
      if (queue.state !== "unknown" || cut === slotsCut) {
        const cause = forecastCause();
        await write(to, cause, () => {
          saveAutoChange(db, projectId, { at, from: subscriptions, to: next, ...figures });
          saveSlotsCut(db, projectId, cut);
          // The writer logs a changed limit only.
          if (to === limit) recordAudit(db, { projectId, path: AUTO_LIMIT_PATH, actor: "Work Board", outcome: "held", occupancy: null, limit, cause: `subscriptions ${subscriptions} → ${next}; ${cause}` });
        });
        return;
      }
    }
    // 3. A long queue takes one card off every hour.
    if (queue.state === "known" && queue.mean >= CUT_QUEUE && limit > min && waited(settings.slotsDownAt)) {
      await write(limit - 1, queueCause, () => saveSlotsCut(db, projectId, slotsCut + 1, { down: at }));
      return;
    }
    // 4. A short queue gives one back every hour.
    if (queue.state === "known" && queue.mean < HOLD_QUEUE && slotsCut > 0 && waited(settings.slotsDownAt) && waited(settings.slotsUpAt)) {
      slotsRefused = await write(limit + 1, queueCause, () => saveSlotsCut(db, projectId, slotsCut - 1, { up: at }));
      returnedLast = slotsRefused === undefined && slotsCut === 1;
      return;
    }
    // 5. The subscriptions go up, only with nothing taken off and a short queue or none.
    const short = queue.state === "absent" || (queue.state === "known" && queue.mean < HOLD_QUEUE);
    if ("why" in figures || paused || !short || slotsCut > 0 || figures.forecast >= RAISE_BELOW || figures.share > figures.usual || limit >= max) return;
    if (!(await anotherSlotUsable(bb, store, projectId, limit))) { noCardWaiting = true; return; }
    raiseRefused = await write(limit + 1, forecastCause(), () => saveAutoChange(db, projectId, { at, from: limit, to: limit + 1, ...figures }));
  };
  await step();

  const now = getAutoLimit(db, projectId), current = getLimit(db, projectId);
  if (!sameSettings(now, left.settings) || current.revision !== left.revision || current.limit === null) return;
  saveAutoCheck(db, projectId, {
    at, revision: current.revision,
    subscriptions: subscriptionsReason(figures, { now: nowMs, min, max, subscriptions: current.limit + now.slotsCut, slotsCut: now.slotsCut, changedAt: now.change?.at ?? null, queue, returnedLast, noCardWaiting, refused: raiseRefused }),
    slots: slotsReason(queue, { now: nowMs, min, limit: current.limit, slotsCut: now.slotsCut, downAt: now.slotsDownAt, upAt: now.slotsUpAt, returnedLast, refused: slotsRefused }),
  });
  publishProjectsChanged(bb, projectId);
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();
/** Looks at every project whose limit is automatic and has both bounds. One pass at a time; failures are logged. */
export function sweepAutoLimits(bb: BbPluginApi, store: TasksApiStore, nowMs: () => number = Date.now): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    const projects = db.prepare<[], { project_id: string }>("SELECT project_id FROM project_auto_limits WHERE auto=1 AND min IS NOT NULL AND max IS NOT NULL").all();
    if (!projects.length) return;
    const [forecast, queue] = await Promise.all([
      bb.sdk.plugins.callRpc({ pluginId: TOKENOMOS, method: "limits.forecast.v1", input: {}, outputSchema: forecastSchema, signal: AbortSignal.timeout(READ_TIMEOUT_MS) })
        .then((answer) => forecastSchema.parse(answer))
        .catch((error: unknown) => ({ state: "failed" as const, error: errorMessage(error).slice(0, 200) })),
      readSlotsQueue(bb, nowMs()),
    ]);
    for (const { project_id: projectId } of projects) {
      try { await adjust(bb, store, projectId, forecast, queue, nowMs()); }
      catch (error) { bb.log.warn(`Automatic active-card limit of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
  }).catch((error: unknown) => bb.log.warn(`Automatic active-card limit sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
