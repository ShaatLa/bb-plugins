import { z } from "zod";

export type GitHubPause = { reason: "reserve" | "hourly-cap" | "live-headroom" | "github" | "capacity"; until: number };

export const githubUsageSchema = z.object({
  requestsLastHour: z.number(), lowestCoreRemaining: z.number().nullable(),
  byKind: z.object({ background: z.number(), live: z.number(), foreground: z.number() }).optional(),
  backgroundCap: z.number().optional(),
  backgroundPause: z.object({ reason: z.enum(["reserve", "hourly-cap", "live-headroom", "github", "capacity"]), until: z.iso.datetime() }).nullable(),
  reserveUntil: z.iso.datetime().nullable(),
});

export class QuotaDeferred extends Error {
  constructor(readonly pause: GitHubPause, readonly unit?: number) { super(`GitHub background requests paused (${pause.reason}) until ${new Date(pause.until).toISOString()}.`); }
}

export class GitHubThrottled extends Error {
  constructor(until: number) { super(`GitHub rate limit reached; requests resume at ${new Date(until).toISOString()}.`); }
}
