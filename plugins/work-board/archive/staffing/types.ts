import { z } from "zod";
export const quotaObservationSchema = z.union([z.object({ source: z.literal("tokenomos"), observedAt: z.string(), figures: z.record(z.string(), z.unknown()) }).strict(), z.object({ unavailable: z.literal(true), observedAt: z.string() }).strict()]);
export type QuotaObservation = z.infer<typeof quotaObservationSchema>;
