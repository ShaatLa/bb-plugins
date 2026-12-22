import { z } from "zod";

// The wire between Work Board and Spawn Gate for active-card slots (v1). Work Board authenticates every method below with the host's named caller
// (`experimental_caller`: a plugin with the exact id "spawn-gate"). Recipient eligibility is a peer opt-in, not proof of the invoking process's identity.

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

/**
 * The retryable hold Work Board gives a new slot while the host cannot yet show which cards a possibly executing session works on. It keeps the existing wire shape (`scope_mismatch`, `retryable: true`)
 * and is told apart from every other `scope_mismatch` by its fixed leading text.
 */
export const OCCUPANCY_PROOF_HOLD_PREFIX = "Active-card occupancy is not yet verified";
export const OCCUPANCY_PROOF_HOLD_MESSAGE = `${OCCUPANCY_PROOF_HOLD_PREFIX}: the host could not yet show which cards a running session works on, so no new slot was reserved. Nothing was started; the same request can be sent again.`;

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
  "activeCards.inspect.v1": { input: z.object({ taskId: ulid, bbProjectId, parentThreadId: threadId.optional() }).strict(), output: gateInspectOutput },
  "activeCards.reserve.v1": {
    input: z.object({ attemptId: attemptIdSchema, taskId: ulid, bbProjectId, parentThreadId: threadId, role: roleKey, workBoardLaunchId: z.string().min(1).max(64).optional(), allowRecipientDelivery: z.literal(true).optional() }).strict(),
    output: z.union([gateOffSchema, gateReceiptSchema, gateHeldSchema]),
  },
  "activeCards.settle.v1": {
    // `operatorClose` tags the one settlement Spawn Gate makes inside an owner-approved close, and only for `child_stopped` with its child. The tag grants nothing by itself: Work Board
    // authorizes the release from its own stored grant, claim and release marker, and the authenticated peer. An untagged settlement is the ordinary one and is unchanged.
    input: z.object({ attemptId: attemptIdSchema, reservationId, outcome: z.enum(GATE_OUTCOMES), threadId: threadId.optional(), operatorClose: z.literal(true).optional() }).strict()
      .refine((input) => input.operatorClose === undefined || (input.outcome === "child_stopped" && input.threadId !== undefined), { message: "operatorClose is legal only for child_stopped with its child" }),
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
/**
 * The one method Work Board calls on Spawn Gate for the owner-approved close of an exact attempt (a row of the operator's grant, `active-limit/resolution/grant.ts`). `verify` only reads and
 * writes nothing; `close` re-verifies, closes Spawn Gate's side and settles with the existing `activeCards.settle.v1` tuple (`child_stopped` and the child). Work Board's own
 * fields are its stored, immutable snapshot of the attempt; Spawn Gate compares every one with its ledger row.
 */
/** One recorded time with the label of where it was read (`^[a-z0-9:_.-]{1,80}$`); Spawn Gate stores both in its audit and never takes either as proof. */
export const operatorCloseFact = z.object({ at: isoTime, source: z.string().regex(/^[a-z0-9:_.-]{1,80}$/) }).strict();
/**
 * The one-time install of the same approval in Spawn Gate's write-once copy, called by Work Board inside its own registration with the host-verified manager. Spawn Gate derives its own
 * binding from its ledger rows and answers `installed` (first time), `present` (the same grant again) or `held`; it never replaces or reads back.
 */
export const OPERATOR_CLOSE_GRANT_METHOD = "activeCards.operatorCloseGrant.v1";
export const operatorCloseGrantInputSchema = z.object({
  decisionId: ulid, decisionRevision: z.number().int().min(1), optionId: ulid, operatorThreadId: threadId,
  pairs: z.array(z.object({ taskKey: z.string().min(1).max(40), attemptId: attemptIdSchema, reservationId, childThreadId: threadId, workBoardProjectId: ulid }).strict()).min(1).max(3),
}).strict();
export type OperatorCloseGrantInput = z.infer<typeof operatorCloseGrantInputSchema>;
export const operatorCloseGrantOutputSchema = z.union([
  z.object({ status: z.enum(["installed", "present"]), pairs: z.number().int().min(1).max(3) }).strict(),
  z.object({ status: z.literal("held"), message: z.string().max(600), retryable: z.boolean() }).strict(),
]);
export type OperatorCloseGrantOutput = z.infer<typeof operatorCloseGrantOutputSchema>;
export const OPERATOR_CLOSE_METHOD = "activeCards.operatorClose.v1";
export const operatorCloseInputSchema = z.object({
  phase: z.enum(["verify", "close"]),
  decisionId: ulid, decisionRevision: z.number().int().min(1), optionId: ulid,
  operatorThreadId: threadId,
  attemptId: attemptIdSchema, reservationId, childThreadId: threadId,
  taskId: ulid, taskKey: z.string().min(1).max(40), workBoardProjectId: ulid, bbProjectId, parentThreadId: threadId, role: roleKey,
  /** Work Board's own journal times for the child (the attach, the completed turn, the missing detach); Spawn Gate stores them in its audit and never takes them as proof. */
  facts: z.object({ attachedAt: operatorCloseFact.optional(), finalMessageAt: operatorCloseFact.optional(), detachedMissingAt: operatorCloseFact.optional() }).strict(),
  /** The original dispatch marker of this exact attempt, as Spawn Gate's `verify` returned it; sent back, only with `close`, so both sides hold the same one through the settlement. */
  expectedDispatchAt: isoTime.optional(),
  /** The current host-verified thread that resumes a close another operator started; `operatorThreadId` stays the original claimant. Absent when it is the same. */
  resumedBy: threadId.optional(),
}).strict();
export type OperatorCloseInput = z.infer<typeof operatorCloseInputSchema>;
export const operatorCloseOutputSchema = z.union([
  z.object({ status: z.enum(["verified", "closed"]), attemptId: attemptIdSchema, reservationId, childThreadId: threadId, dispatchAt: isoTime.optional() }).strict(),
  z.object({ status: z.literal("held"), message: z.string().max(600), retryable: z.boolean() }).strict(),
]);
export type OperatorCloseOutput = z.infer<typeof operatorCloseOutputSchema>;

export { isoTime as gateIsoTime, ulid as gateUlid };
