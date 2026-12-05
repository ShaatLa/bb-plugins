import { z } from "zod";
import { unresolvedAttemptSchema } from "./active-gate";

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** The largest limit the owner can set; a bound, not a recommendation. */
export const ACTIVE_CARD_LIMIT_MAX = 100;
export const ACTIVE_LIMIT_OWNER_ONLY = "The active-card limit is changed by the owner in the project settings or the top bar of the board";
export const activeCardLimitSchema = z.number().int().min(1).max(ACTIVE_CARD_LIMIT_MAX).nullable();

const holderSchema = z.object({
  taskId: ulid, key: z.string(), title: z.string(), status: z.string(),
  reasons: z.array(z.enum(["lead", "work", "reservation", "delivery", "open_pr"])),
  reservation: z.enum(["reserved", "unknown"]).optional(), reservationId: z.string().optional(),
}).strict();

const preparationSchema = z.object({ projectId: ulid, typeId: z.string().uuid(), name: z.string(), legacyLimit: activeCardLimitSchema,
  legacyRevision: z.number().int().min(0), revision: z.number().int().min(1), exemptions: z.literal("none"), updatedAt: z.string() }).strict();

export const activeLimitMethods = {
  getTypePreparation: {
    input: z.object({ projectId: ulid }).strict(),
    output: z.object({ preparation: preparationSchema.nullable(), receipts: z.array(z.object({ kind: z.string(), id: z.string(), taskId: z.string(), state: z.string() }).strict()) }).strict(),
  },
  saveTypePreparation: {
    input: z.object({ projectId: ulid, name: z.string(), expectedLegacyRevision: z.number().int().min(0), expectedPreparationRevision: z.number().int().min(0), confirmSoleDefault: z.literal(true) }).strict(),
    output: preparationSchema,
  },
  getActiveCardLimit: {
    input: z.object({ projectId: ulid }).strict(),
    output: z.object({
      limit: activeCardLimitSchema, revision: z.number().int().min(0), count: z.number().int().min(0), pending: z.number().int().min(0),
      overLimit: z.boolean(), verified: z.boolean(), readAt: z.string(), holders: z.array(holderSchema),
      enablement: z.object({ allowed: z.boolean(), reason: z.string().optional() }).strict(),
      gateAttempts: z.array(unresolvedAttemptSchema),
      processCards: z.array(z.object({ taskId: ulid, key: z.string(), title: z.string() }).strict()),
      audit: z.array(z.object({ id: z.number(), at: z.string(), path: z.string(), actor: z.string(), outcome: z.string(), taskKey: z.string().nullable(), occupancy: z.number().nullable(), limit: z.number().nullable(), cause: z.string() }).strict()),
    }).strict(),
  },
  // The owner's write (settings page and top bar). It is checked against the revision it was read at; a stale one writes nothing and answers with the current value.
  updateActiveCardLimit: {
    input: z.object({ projectId: ulid, limit: activeCardLimitSchema, expectedRevision: z.number().int().min(0) }).strict(),
    output: z.object({ status: z.enum(["saved", "conflict", "refused"]), limit: activeCardLimitSchema, revision: z.number().int().min(0), message: z.string().optional() }).strict(),
  },
  // The owner designates a card as a process card, which holds no slot. The app route only; the CLI has no such command.
  updateProcessCard: {
    input: z.object({ projectId: ulid, taskId: ulid, process: z.boolean() }).strict(),
    output: z.object({ process: z.boolean() }).strict(),
  },
  // The owner's request to reconcile one Spawn Gate attempt (exact reservation, with a reason): Spawn Gate settles it from its own evidence, nothing is released here.
  requestGateReconciliation: {
    input: z.object({ projectId: ulid, taskId: ulid, reservationId: z.string().min(1).max(64), reason: z.string().trim().min(1).max(300) }).strict(),
    output: z.object({ requested: z.boolean(), state: z.string().nullable(), message: z.string() }).strict(),
  },
  releaseActiveCardReservation: {
    input: z.object({ projectId: ulid, taskId: ulid, reservationId: z.string().min(1) }).strict(),
    output: z.object({ released: z.number().int().min(0) }).strict(),
  },
} as const;
