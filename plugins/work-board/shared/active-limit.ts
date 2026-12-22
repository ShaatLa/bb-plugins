import { z } from "zod";
import { unresolvedAttemptSchema } from "./active-gate";

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** The code of the refusal a start, attach or role that needs a slot gets at a full limit. */
export const ACTIVE_CARD_LIMIT_CODE = "project_active_card_limit";
/** How the records of a role the owner's card picker assigned above the limit name their actor: the route, not a proven person. */
export const OVER_LIMIT_ACTOR = "owner-app route (caller unverified)";
/** The largest limit the owner can set; a bound, not a recommendation. */
export const ACTIVE_CARD_LIMIT_MAX = 100;
export const ACTIVE_LIMIT_OWNER_ONLY = "The active-card limit is changed by the owner in the project settings or the top bar of the board";
export const activeCardLimitSchema = z.number().int().min(1).max(ACTIVE_CARD_LIMIT_MAX).nullable();

const holderSchema = z.object({
  taskId: ulid, key: z.string(), title: z.string(), status: z.string(),
  reasons: z.array(z.enum(["lead", "work", "reservation", "delivery", "open_pr", "turn"])),
  reservation: z.enum(["reserved", "unknown"]).optional(), reservationId: z.string().optional(),
  /** The recorded event that gave the card its slot; null when none explains it ("path unknown"). */
  origin: z.object({ path: z.string(), at: z.string(), cause: z.string() }).strict().nullable(),
  /** The identity of the turn claim holding the slot, for the owner's release. */
  turnClaim: z.object({ dispatchKey: z.string(), claimedAt: z.string() }).strict().optional(),
  /** When a role was last assigned to this card above the limit through the owner-app route, in this tracker: history, not a reason the card holds its slot. */
  overLimitAssignedAt: z.string().optional(),
}).strict();

export const activeLimitMethods = {
  getActiveCardLimit: {
    input: z.object({ projectId: ulid }).strict(),
    output: z.object({
      limit: activeCardLimitSchema, revision: z.number().int().min(0), count: z.number().int().min(0), pending: z.number().int().min(0),
      overLimit: z.boolean(), verified: z.boolean(), readAt: z.string(), holders: z.array(holderSchema),
      unresolved: z.array(z.object({ taskId: ulid, key: z.string(), threadId: z.string(), reasonCode: z.string(), reason: z.string(), recovery: z.string() }).strict()).optional(),
      enablement: z.object({ allowed: z.boolean(), reason: z.string().optional() }).strict(),
      gateAttempts: z.array(unresolvedAttemptSchema),
      audit: z.array(z.object({ id: z.number(), at: z.string(), path: z.string(), actor: z.string(), outcome: z.string(), taskKey: z.string().nullable(), occupancy: z.number().nullable(), limit: z.number().nullable(), cause: z.string() }).strict()),
    }).strict(),
  },
  // The owner's write (settings page and top bar). It is checked against the revision it was read at; a stale one writes nothing and answers with the current value.
  updateActiveCardLimit: {
    input: z.object({ projectId: ulid, limit: activeCardLimitSchema, expectedRevision: z.number().int().min(0) }).strict(),
    output: z.object({ status: z.enum(["saved", "conflict", "refused"]), limit: activeCardLimitSchema, revision: z.number().int().min(0), message: z.string().optional() }).strict(),
  },
  // The owner's request to reconcile one Spawn Gate attempt (exact reservation, with a reason): Spawn Gate settles it from its own evidence, nothing is released here.
  requestGateReconciliation: {
    input: z.object({ projectId: ulid, taskId: ulid, reservationId: z.string().min(1).max(64), reason: z.string().trim().min(1).max(300) }).strict(),
    output: z.object({ requested: z.boolean(), state: z.string().nullable(), message: z.string() }).strict(),
  },
  // The owner's release of a turn claim that nothing settled, by card.
  releaseTurnClaim: {
    input: z.object({ projectId: ulid, taskId: ulid, dispatchKey: z.string().min(1), claimedAt: z.string().min(1) }).strict(),
    output: z.object({ released: z.number().int().min(0) }).strict(),
  },
  releaseActiveCardReservation: {
    input: z.object({ projectId: ulid, taskId: ulid, reservationId: z.string().min(1) }).strict(),
    output: z.object({ released: z.number().int().min(0) }).strict(),
  },
} as const;
