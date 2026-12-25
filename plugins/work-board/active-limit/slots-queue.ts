import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { errorMessage } from "../shared/errors";

// The queue of the Slots plugin, as the automatic active-card limit counts it: the heavy runs of every machine that have waited longer than a
// minute, averaged over the readings of the last hour. Slots answers for the moment only, so each sweep saves one reading.

const SLOTS = "slots";
const LIST_TIMEOUT_MS = 10_000;
/** Longer than other reads: Slots is slowest to answer exactly when its queue is long, and this sweep runs every 10 minutes. */
const STATUS_TIMEOUT_MS = 30_000;
const WAITED_MS = 60_000;
const WINDOW_MS = 60 * 60_000;
/** One reading every 10 minutes: a seventh one at the edge of the hour is never counted. */
const READINGS = 6;
const MIN_READINGS = 3;

/** From this mean the limit does not grow. */
export const HOLD_QUEUE = 3;
/** From this mean the queue takes a card off the limit every hour. */
export const CUT_QUEUE = 7;

/** `absent`: Slots is not installed or turned off. `unknown`: it gave no answer, or there are too few readings yet. */
export type SlotsQueue = { state: "absent" } | { state: "unknown" } | { state: "known"; mean: number };

const statusSchema = z.object({
  ok: z.literal(true),
  data: z.object({ at: z.number(), pools: z.array(z.object({ pool: z.string(), queue: z.array(z.object({ createdAt: z.number() })) })) }),
});

export async function readSlotsQueue(bb: BbPluginApi, nowMs: number): Promise<SlotsQueue> {
  try {
    const { plugins } = await bb.sdk.plugins.list({ signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (!plugins.some((plugin) => plugin.id === SLOTS && plugin.enabled)) return { state: "absent" };
    const { data } = statusSchema.parse(await bb.sdk.plugins.callRpc({ pluginId: SLOTS, method: "status", input: {}, outputSchema: statusSchema, signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) }));
    const waiting = data.pools.filter((pool) => pool.pool === "heavy").flatMap((pool) => pool.queue).filter((entry) => data.at - entry.createdAt > WAITED_MS).length;
    const db = bb.storage.database(), since = new Date(nowMs - WINDOW_MS).toISOString();
    db.prepare<[string]>("DELETE FROM slots_queue_samples WHERE at<=?").run(since);
    db.prepare<[string, number]>("INSERT OR REPLACE INTO slots_queue_samples(at, waiting) VALUES (?,?)").run(new Date(nowMs).toISOString(), waiting);
    const readings = db.prepare<[string, number], { waiting: number }>("SELECT waiting FROM slots_queue_samples WHERE at>? ORDER BY at DESC LIMIT ?").all(since, READINGS);
    if (readings.length < MIN_READINGS) return { state: "unknown" };
    return { state: "known", mean: readings.reduce((sum, reading) => sum + reading.waiting, 0) / readings.length };
  } catch (error) {
    bb.log.warn(`Automatic active-card limit could not read the Slots queue: ${errorMessage(error)}`);
    return { state: "unknown" };
  }
}
