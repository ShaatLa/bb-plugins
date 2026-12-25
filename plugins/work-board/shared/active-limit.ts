import { z } from "zod";
import { unresolvedAttemptSchema } from "./active-gate";

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);

/** The code of the refusal a start, attach or role that needs a slot gets at a full limit. */
export const ACTIVE_CARD_LIMIT_CODE = "project_active_card_limit";
/** How the records of a role the owner's card picker assigned above the limit name their actor: the route, not a proven person. */
export const OVER_LIMIT_ACTOR = "owner-app route (caller unverified)";
/** The largest limit the owner can set; a bound, not a recommendation. */
export const ACTIVE_CARD_LIMIT_MAX = 100;
export const activeCardLimitSchema = z.number().int().min(1).max(ACTIVE_CARD_LIMIT_MAX).nullable();

/** The order in which a freed slot goes to the cards waiting for one; a project setting, `finish_first` by default. */
export const FREED_SLOT_MODES = ["finish_first", "start_more"] as const;
export type FreedSlotMode = (typeof FREED_SLOT_MODES)[number];
export const FREED_SLOT_MODE_KEY = "freedSlotMode";
export const FREED_SLOT_MODE_NAMES: Record<FreedSlotMode, string> = { finish_first: "Finish first", start_more: "Start more" };
/** The rule a card got its slot by; an audit cause starts with it and the menu shows it as a tag. */
export const SLOT_RULES = ["Urgent", "Last step", "Started", "New"] as const;
export type SlotRule = (typeof SLOT_RULES)[number];
/** The most started, unfinished cards is this many times the active limit; urgent cards are exempt. */
export const STARTED_CAP_FACTOR = 2;

/** An automatic limit changes at most once in this time. */
export const AUTO_LIMIT_PAUSE_MS = 6 * 60 * 60_000;
/** The project settings of the automatic limit, by their `config get/set` keys. */
export const AUTO_LIMIT_KEYS = { activeCardLimitAuto: "auto", activeCardLimitMin: "min", activeCardLimitMax: "max" } as const;
export type AutoLimitKey = keyof typeof AUTO_LIMIT_KEYS;
export const isAutoLimitKey = (key: string): key is AutoLimitKey => Object.hasOwn(AUTO_LIMIT_KEYS, key);

/** Why a part of the automatic limit is as it is; `until` is the time before which it takes no step. */
const autoReasonSchema = z.object({ text: z.string(), until: z.string().optional() }).strict();
export type AutoReason = z.infer<typeof autoReasonSchema>;
/** One check of the sweep, for the limit's `revision`. `slots` is null without Slots and with nothing taken off. */
const autoCheckSchema = z.object({ at: z.string(), revision: z.number().int(), subscriptions: autoReasonSchema, slots: autoReasonSchema.nullable() }).strict();
export type AutoCheck = z.infer<typeof autoCheckSchema>;

const autoLimitViewSchema = z.object({
  enabled: z.boolean(), min: activeCardLimitSchema, max: activeCardLimitSchema,
  slotsCut: z.number().int().min(0), check: autoCheckSchema.nullable(),
}).strict();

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
      auto: autoLimitViewSchema,
      freedSlotMode: z.enum(FREED_SLOT_MODES),
      /** Started, unfinished cards against their cap (null with the limit off); `datePaused` wait only for a date and are not counted. */
      startCap: z.object({ started: z.number().int().min(0), cap: z.number().int().min(0).nullable(), datePaused: z.number().int().min(0) }).strict(),
    }).strict(),
  },
  // The owner's write of one setting of the automatic limit: the mode ("on" or "off") or one bound.
  updateActiveCardAuto: {
    input: z.object({ projectId: ulid, key: z.enum(["activeCardLimitAuto", "activeCardLimitMin", "activeCardLimitMax"]), value: z.union([z.enum(["on", "off"]), activeCardLimitSchema]) }).strict(),
    output: z.object({ status: z.enum(["saved", "refused"]), message: z.string().optional() }).strict(),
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

/** Preserve the distinction between shares when whole percentages coincide. */
export function sharePercentages(share: number, usual: number): [string, string] {
  const decimal = Math.round(share) === Math.round(usual);
  const format = (value: number) => decimal ? value.toFixed(1) : String(Math.round(value));
  return [`${format(share)}%`, `${format(usual)}%`];
}
