import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * Test kit: the host's check of a `message.dispatch` decision. SDK 0.6.132 exports neither its constant nor its decision schema, so the limit is read from the contract the installed SDK ships (the
 * bundle its test harness is built from) and the schema is the host's own shape: a wait needs a reason of 1..limit UTF-16 code units and an optional non-negative integer time; a decision the host
 * rejects makes the message fail with `dispatch_hook_failed`. `sdkWaitContract()` fails when the shipped contract no longer has the shape this kit mirrors.
 */
export function sdkWaitContract(): { limit: number } {
  const bundle = readFileSync(join(dirname(createRequire(import.meta.url).resolve("@get-bb/plugin-sdk/testing")), "app.js"), "utf8");
  const limit = /QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH = (\d+);/.exec(bundle)?.[1];
  if (!limit) throw new Error("the SDK no longer ships QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH");
  if (!/queuedMessageWaitReasonSchema = \w+\.string\(\)\.min\(1\)\.max\(QUEUED_MESSAGE_WAIT_REASON_MAX_LENGTH\);/.test(bundle)) throw new Error("the SDK's wait reason schema changed");
  return { limit: Number(limit) };
}

const time = z.number().int().nonnegative().nullable().optional();
export const hostDecisionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("proceed") }),
  z.object({ action: z.literal("wait"), reason: z.string().min(1).max(sdkWaitContract().limit), recheckAt: time, sendAt: time }).refine((decision) => decision.recheckAt === undefined || decision.sendAt === undefined),
  z.object({ action: z.literal("reject"), message: z.string().min(1) }),
]);

/** The decision as the host would take it, or the validation error that would have failed the message. */
export const hostAccepts = (decision: unknown) => hostDecisionSchema.safeParse(decision);
