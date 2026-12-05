import { z } from "zod";

// The wire between Work Board and Spawn Gate for active-card slots (v1). Work Board authenticates every method below with the host's named caller
// (`experimental_caller`: a plugin with the exact id "spawn-gate"); nothing here carries an actor, an authorization flag or an occupancy claim from the caller.

const ulid = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export const attemptIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const bbProjectId = z.string().regex(/^proj_[A-Za-z0-9_]{1,120}$/);
const threadId = z.string().regex(/^thr_[A-Za-z0-9_]{1,120}$/);
const roleKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const reservationId = z.string().min(1).max(64);
const isoTime = z.string().max(40);
const activeCardLimitSchema = z.number().int().min(1).max(100).nullable();

/** The typed holds of inspect, reserve and settle. Unverified or unreadable host proof is `scope_mismatch` with `retryable: true` and an explicit pending text. */
export const GATE_HOLD_CODES = ["project_active_card_limit", "project_active_card_launch_unresolved", "scope_mismatch", "card_ineligible", "attempt_conflict", "unsupported"] as const;
export type GateHoldCode = (typeof GATE_HOLD_CODES)[number];

const heldFields = { status: z.literal("held"), message: z.string().max(600), retryable: z.boolean(), occupied: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() };
export const gateHeldSchema = z.object({ ...heldFields, reasonCode: z.enum(GATE_HOLD_CODES) }).strict();
export type GateHeld = z.infer<typeof gateHeldSchema>;
/** Only Spawn Gate's reconcile response carries the distinct `reconciliation_pending` (its own settle parser does not accept it). */
const reconcileHeldSchema = z.object({ ...heldFields, reasonCode: z.enum([...GATE_HOLD_CODES, "reconciliation_pending"]) }).strict();

const scope = { attemptId: attemptIdSchema, taskId: ulid, workBoardProjectId: ulid, bbProjectId };
export const GATE_STATES = ["reserved", "unknown", "attachment_pending", "attached", "released"] as const;
export const GATE_SLOTS = ["new", "existing", "exempt"] as const;
export const gateReceiptSchema = z.object({
  status: z.enum(GATE_STATES), ...scope, reservationId, slot: z.enum(GATE_SLOTS), threadId: threadId.nullable(),
}).strict();
export type GateReceipt = z.infer<typeof gateReceiptSchema>;
export const gateOffSchema = z.object({ status: z.literal("off"), ...scope, revision: z.number().int().min(0) }).strict();
export type GateOff = z.infer<typeof gateOffSchema>;

export const gateInspectOutput = z.union([
  z.object({
    status: z.literal("ok"), taskId: ulid, workBoardProjectId: ulid, bbProjectId, limit: activeCardLimitSchema, occupied: z.number().int().min(0),
    revision: z.number().int().min(0), verified: z.boolean(), admission: z.enum(["off", "exempt", "holds_slot", "available", "full"]),
  }).strict(),
  gateHeldSchema,
]);

export const GATE_OUTCOMES = ["no_start", "unknown", "child_confirmed", "child_stopped"] as const;

/** The peer methods Work Board provides to Spawn Gate (versioned in the name, strict flat inputs). */
export const activeCardGateMethods = {
  "activeCards.inspect.v1": { input: z.object({ taskId: ulid, bbProjectId }).strict(), output: gateInspectOutput },
  "activeCards.reserve.v1": {
    input: z.object({ attemptId: attemptIdSchema, taskId: ulid, bbProjectId, parentThreadId: threadId, role: roleKey, workBoardLaunchId: z.string().min(1).max(64).optional() }).strict(),
    output: z.union([gateOffSchema, gateReceiptSchema, gateHeldSchema]),
  },
  "activeCards.settle.v1": {
    input: z.object({ attemptId: attemptIdSchema, reservationId, outcome: z.enum(GATE_OUTCOMES), threadId: threadId.optional() }).strict(),
    output: z.union([gateReceiptSchema, gateHeldSchema]),
  },
} as const;

/** What Work Board reads from Spawn Gate before it lets the owner turn the limit on or raise it. */
export const gateCapabilitySchema = z.object({ protocol: z.literal(1), cardStarts: z.literal("required") }).strict();
/** Spawn Gate's answer to the owner's reconciliation request: the stored receipt, or a typed hold (never Off). */
export const gateReconcileOutput = z.union([gateReceiptSchema, reconcileHeldSchema]);
export const GATE_PLUGIN = "spawn-gate";
export const unresolvedAttemptSchema = z.object({
  attemptId: attemptIdSchema, reservationId, taskId: ulid, key: z.string(), state: z.enum(["reserved", "unknown", "attachment_pending"]), slot: z.enum(GATE_SLOTS),
  threadId: z.string().nullable(), pendingReason: z.string().nullable(), createdAt: isoTime,
}).strict();
export type GateStateUnresolved = "reserved" | "unknown" | "attachment_pending";
export const GATE_UNRESOLVED: readonly GateStateUnresolved[] = ["reserved", "unknown", "attachment_pending"];
export { isoTime as gateIsoTime, ulid as gateUlid };
