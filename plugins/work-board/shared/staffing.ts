import { z } from "zod";
import { staffingPair } from "./staffing-pair";

/** The roles a staffing round can launch: the same exact keys Spawn Gate's card builder and the Overview gate use. */
export const LAUNCH_ROLES = ["executor", "designer", "qa"] as const;
export type LaunchRole = (typeof LAUNCH_ROLES)[number];
export const SPAWN_GATE = "spawn-gate";
/** A step still missing this long after it became the next one is reminded once. */
export const REMINDER_AFTER_MS = 30 * 60_000;

const id = z.string().min(1).max(200);
export const profileKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "A profile key is lowercase letters, digits and hyphens, starting with a letter");
export const launchRole = z.enum(LAUNCH_ROLES);
const reason = z.string().trim().min(1).max(2_000);
export const profileTuple = z.object({
  providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/),
  modelId: z.string().min(1).max(300).regex(/^\S+$/),
  effort: z.string().regex(/^[a-z0-9_-]{1,32}$/),
}).strict();

/** What a staffed launch is built from; identical to Spawn Gate's `staffing.start.v1` claim, so the claim never needs translating. */
export const builderInputsSchema = z.object({
  task: z.string().trim().min(1).max(102_400),
  boundary: z.string().max(20_000).optional(),
  consumers: z.string().max(20_000).optional(),
  brief: z.string().refine((value) => new TextEncoder().encode(value).length <= 102_400 && !/[\uD800-\uDFFF]/u.test(value), "The brief is at most 102,400 bytes of UTF-8").optional(),
  planPart: z.object({
    selector: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
    planVersion: z.number().int().positive(),
  }).strict().optional(),
  environment: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("existing"), environmentId: id }).strict(),
    z.object({ kind: z.literal("worktree"), baseBranch: z.string().min(1).max(1024).optional() }).strict(),
  ]).optional(),
}).strict();
export type BuilderInputs = z.infer<typeof builderInputsSchema>;

export const baseBinding = z.object({
  attemptId: id, projectId: id, taskId: id, roundId: id, roundRevision: z.number().int().positive(),
  role: launchRole, parentThreadId: id, builderInputs: builderInputsSchema, aboveDefaultReason: z.string().trim().max(2_000).optional(),
}).strict();
export const emergencySelection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), profileKey }).strict(),
  profileTuple.extend({ kind: z.literal("explicit") }),
]);
export const claimBindingSchema = z.discriminatedUnion("kind", [
  baseBinding.extend({ kind: z.literal("automatic"), profileKey }),
  baseBinding.extend({ kind: z.literal("emergency"), actorThreadId: id, reason, selection: emergencySelection }),
]);
export type ClaimBinding = z.infer<typeof claimBindingSchema>;
export const HELD_CODES = ["staffing_disabled", "stale_claim", "plan_not_approved", "recap_not_approved", "dependency_blocked", "queue_blocked", "role_filled", "parent_unavailable"] as const;
export type HeldCode = (typeof HELD_CODES)[number];
export const claimOutputSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("missing") }).strict(),
  z.object({ status: z.literal("held"), binding: claimBindingSchema, reasonCode: z.enum(HELD_CODES), message: z.string() }).strict(),
  z.object({ status: z.literal("ready"), binding: claimBindingSchema }).strict(),
]);
export const attemptInput = z.object({ attemptId: id }).strict();

const actual = profileTuple.extend({ tier: z.string() });
const started = z.object({
  attemptId: id, status: z.literal("started"), threadId: z.string().min(1), actual,
  catalogRevision: id, fallbackReason: z.string().max(2_000).optional(), attachment: z.enum(["pending", "confirmed", "unconfirmed"]),
}).strict();
const REFUSED = ["unsupported", "stale_claim", "profile_unavailable", "profile_invalid", "gate_refused", "no_valid_equivalent"] as const;
/** What Spawn Gate's start and outcome methods answer; `missing` only on the outcome read. */
export const spawnOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ attemptId: id, status: z.literal("missing") }).strict(),
  z.object({ attemptId: id, status: z.literal("in_progress") }).strict(),
  z.object({ attemptId: id, status: z.literal("refused"), reasonCode: z.enum(REFUSED), message: z.string() }).strict(),
  z.object({ attemptId: id, status: z.literal("held"), reasonCode: z.enum(["above_default_reason_required", "project_active_card_limit"]), message: z.string() }).strict(),
  z.object({ attemptId: id, status: z.literal("unknown"), message: z.string() }).strict(),
  started,
]);
export type SpawnOutcome = z.infer<typeof spawnOutcomeSchema>;

export const profileListSchema = z.object({
  revision: z.string(),
  profiles: z.array(z.object({ key: profileKey, label: z.string(), heavy: z.boolean(), status: z.enum(["available", "invalid", "unverified"]) })),
}).strict();
export type ProfileList = z.infer<typeof profileListSchema>;

/**
 * The sentence a hold or refusal code stands for. A live event carries the peer's own message; an archive carries only the code (a peer or error text is never
 * exported), so readers fall back to this table and an imported log reads the same.
 */
export const CODE_TEXT: Record<string, string> = {
  above_default_reason_required: "the profile is above the role's default and needs a reason; nothing was admitted",
  project_active_card_limit: "the project is at its active-card limit",
  catalog_empty: "the project's staffing catalog has no available selection",
  catalog_unavailable: "the catalog could not be verified",
  no_eligible_selection: "no catalog selection met launch policy",
  quota_unavailable: "quota room could not be verified",
  quota_exhausted: "the eligible providers have no quota room",
  capacity_unavailable: "the requested capacity could not be verified",
  invalid_selection: "the staffing selection was refused",
  spawn_gate_unavailable: "Spawn Gate could not be reached; nothing was started",
  unsupported: "Spawn Gate does not provide the staffing contract",
  stale_claim: "the claim no longer matched the card",
  profile_unavailable: "the profile is not available in the catalog",
  profile_invalid: "the profile's model or effort is not valid on this host",
  gate_refused: "Spawn Gate's launch policy refused the start",
  no_valid_equivalent: "no valid equivalent was left for the profile",
};
export const codeText = (code: unknown): string => (typeof code === "string" ? CODE_TEXT[code] ?? code : "");

/** The peer methods Spawn Gate calls on Work Board. */
export const staffingPeerMethods = {
  "staffing.claim.get.v1": { input: attemptInput, output: claimOutputSchema },
} as const;

// --- What a person or an agent reads ---

export const quotaObservationSchema = z.union([
  z.object({ source: z.literal("tokenomos"), observedAt: z.string(), figures: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ unavailable: z.literal(true), observedAt: z.string() }).strict(),
]);
export type QuotaObservation = z.infer<typeof quotaObservationSchema>;

const selectionViewFields = { profile: profileKey.optional(), pair: staffingPair.optional() };
const proposalView = z.object({ ...selectionViewFields, reason: z.string(), by: z.string(), at: z.string(), catalogRevision: z.string().nullable(), quota: quotaObservationSchema.nullable() }).strict();
const attemptView = z.object({
  attemptId: z.string(), kind: z.enum(["automatic", "emergency"]), state: z.string(), reasonCode: z.string().nullable(), message: z.string().nullable(),
  threadId: z.string().nullable(), attachment: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
}).strict();
const launchView = z.object({
  attemptId: z.string(), kind: z.string(), profileKey: z.string().nullable(), threadId: z.string(), tier: z.string().nullable(), providerId: z.string(), modelId: z.string(), effort: z.string(),
  placement: z.object({ hostId: id.nullable(), environmentId: id.nullable(), familyKey: id.nullable() }).strict().optional(),
  selectionReason: z.string().optional(),
  catalogRevision: z.string().nullable(), fallbackReason: z.string().nullable(), attachment: z.string(), createdAt: z.string(),
  /** Set when this launch replaced an earlier session of the role: the launch it replaced and why. */
  successorOf: z.object({ previousAttemptId: z.string(), previousThreadId: z.string(), reason: z.string() }).strict().optional(),
}).strict();
export const staffingRoleViewSchema = z.object({
  role: launchRole, revision: z.number().int(), state: z.enum(["waiting", "agreed", "started", "fulfilled", "withdrawn"]), reason: z.string(),
  /** Why an agreed role has not started yet, from the same gates a claim is read against (now, not stored). */
  hold: z.object({ code: z.string(), message: z.string() }).strict().nullable(),
  leadProposal: proposalView.nullable(), plannerProposal: proposalView.nullable(),
  effective: z.object({ ...selectionViewFields, how: z.string(), by: z.string(), at: z.string(), reason: z.string().nullable() }).strict().nullable(),
  inputs: builderInputsSchema.nullable(), aboveDefaultReason: z.string().nullable(),
  attempts: z.array(attemptView), launch: launchView.nullable(),
}).strict();
export const staffingEventSchema = z.object({
  seq: z.number().int(), roundId: z.string().nullable(), role: z.string().nullable(), kind: z.string(), actor: z.string(), data: z.record(z.string(), z.unknown()), createdAt: z.string(),
}).strict();
export const staffingOutcomeEntrySchema = z.object({ attemptId: z.string(), version: z.number().int(), data: z.record(z.string(), z.unknown()), createdAt: z.string() }).strict();
export const staffingRoundViewSchema = z.object({
  id: z.string(), number: z.number().int(), state: z.enum(["open", "superseded", "closed"]), revision: z.number().int(), planVersion: z.number().int().nullable(),
  declaredBy: z.string(), acting: z.boolean(), plannerThread: z.string().nullable(), imported: z.boolean(), createdAt: z.string(),
  roles: z.array(staffingRoleViewSchema), events: z.array(staffingEventSchema),
}).strict();
export const staffingViewSchema = z.object({
  taskId: z.string(), key: z.string(), enabled: z.boolean(),
  /** The Staffing tab shows for an enabled project, or for a card that already has staffing history (imported rounds included). */
  visible: z.boolean(),
  leadThread: z.string().nullable(), manager: z.string().nullable(), plannerThread: z.string().nullable(),
  /** Enabled, past plan approval, and no round yet: the lead still has to declare the roles. */
  missingDeclaration: z.boolean(),
  rounds: z.array(staffingRoundViewSchema),
  outcomes: z.array(staffingOutcomeEntrySchema),
}).strict();
export type StaffingView = z.infer<typeof staffingViewSchema>;
export type StaffingRoundView = z.infer<typeof staffingRoundViewSchema>;
export type StaffingRoleView = z.infer<typeof staffingRoleViewSchema>;
export type StaffingEvent = z.infer<typeof staffingEventSchema>;

export const staffingSettingSchema = z.object({ projectId: z.string().min(1), enabled: z.boolean() }).strict();
export const staffingSettingViewSchema = staffingSettingSchema.extend({
  protocol: z.union([z.literal(1), z.literal(2)]).optional(),
  readiness: z.enum(["ready", "empty", "unavailable", "incompatible"]).optional(),
  choices: z.array(z.object({ role: launchRole, strength: staffingPair.shape.strength, efforts: z.array(staffingPair.shape.effort) }).strict()).optional(),
});

/** The one agent tool for every staffing write: the host names the calling thread, so no input carries an actor. */
export const staffingToolInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("declare"), key: z.string().min(1), roles: z.array(z.object({ role: launchRole, reason }).strict()).min(1).max(3) }).strict(),
  z.object({ action: z.literal("select_planner"), key: z.string().min(1), plannerThreadId: z.string().startsWith("thr_"), reason }).strict(),
  z.object({
    action: z.literal("propose"), key: z.string().min(1), role: launchRole, profile: profileKey.optional(), pair: staffingPair.optional(), reason, heavyReason: reason.optional(),
    inputs: builderInputsSchema.optional(), aboveDefaultReason: reason.optional(),
  }).strict(),
  z.object({
    action: z.literal("decide"), key: z.string().min(1), role: launchRole, choose: z.enum(["planner", "lead"]), reason, expectedRevision: z.number().int().positive(),
    inputs: builderInputsSchema.optional(), aboveDefaultReason: reason.optional(),
  }).strict(),
  z.object({ action: z.literal("override"), key: z.string().min(1), role: launchRole, profile: profileKey.optional(), pair: staffingPair.optional(), reason, expectedRevision: z.number().int().positive(), inputs: builderInputsSchema.optional(), aboveDefaultReason: reason.optional() }).strict(),
  z.object({ action: z.literal("retry"), key: z.string().min(1), role: launchRole, reason }).strict(),
  z.object({
    action: z.literal("emergency"), key: z.string().min(1), role: launchRole, reason,
    profile: profileKey.optional(), pair: staffingPair.optional(), providerId: profileTuple.shape.providerId.optional(), modelId: profileTuple.shape.modelId.optional(), effort: profileTuple.shape.effort.optional(),
    inputs: builderInputsSchema.optional(), aboveDefaultReason: reason.optional(),
  }).strict(),
  z.object({
    action: z.literal("successor"), key: z.string().min(1), role: launchRole, reason, expectedRevision: z.number().int().positive(), previousAttemptId: id,
    profile: profileKey.optional(), pair: staffingPair.optional(), providerId: profileTuple.shape.providerId.optional(), modelId: profileTuple.shape.modelId.optional(), effort: profileTuple.shape.effort.optional(),
    inputs: builderInputsSchema, aboveDefaultReason: reason.optional(),
  }).strict(),
]);
export type StaffingToolInput = z.infer<typeof staffingToolInput>;
