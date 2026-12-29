import { z } from "zod";
import { oracleReasoningSchema, oracleSessionTypeSchema } from "./oracle";


/** Why a manager session cannot receive notices; each cause has its own text and none is ever reported as another. */
export const MANAGER_CAUSES = ["none", "deleted", "archived", "stopping", "side_chat", "not_found"] as const;
export type ManagerCause = (typeof MANAGER_CAUSES)[number];
export type ManagerLookup =
  | { status: "usable"; threadId: string }
  | { status: "unusable"; cause: ManagerCause; detectedAt: string }
  | { status: "unavailable"; error: string };

const MANAGER_PROBLEM: Record<ManagerCause | "unavailable", string> = {
  none: "No manager chosen",
  deleted: "The manager session was deleted",
  archived: "The manager session is archived",
  stopping: "The manager session is stopping",
  side_chat: "The manager is a side chat",
  not_found: "The manager session no longer exists",
  unavailable: "Could not verify the manager session",
};
/** The line shown in the settings about a manager session that cannot receive notices. */
export const managerProblemText = (lookup: ManagerLookup): string | null =>
  lookup.status === "usable" ? null : MANAGER_PROBLEM[lookup.status === "unusable" ? lookup.cause : "unavailable"];

const trackerProjectId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
/** Which Oracle a settings call reads or writes; without it, the decision Oracle. */
const oracleAudience = z.enum(["decision", "ui"]).optional();

const settingsSchema = z.object({
  trackerId: trackerProjectId,
  linkedBbProjectId: z.string().nullable(),
  manager: z.string().nullable(),
  managerChangedAt: z.string().nullable(),
  managerPrevious: z.string().nullable(),
  managerClaimId: z.string().nullable().optional(),
  /** What a lookup of the saved manager returned just now. */
  managerLookup: z.union([
    z.object({ status: z.literal("usable") }).strict(),
    z.object({ status: z.literal("unusable"), cause: z.enum(MANAGER_CAUSES), detectedAt: z.string() }).strict(),
    z.object({ status: z.literal("unavailable") }).strict(),
  ]),
  managerWarning: z.string().nullable(),
  rotation: z.union([z.object({ state: z.literal("active") }).strict(), z.object({ state: z.literal("failed"), reason: z.string(), successor: z.string().nullable() }).strict()]).nullable().optional(),
}).strict();

/** The owner's settings calls; they join the app's tasks contract, since the settings UI cannot carry a plugin caller. */
export const attentionUiMethods = {
  getOracleSettings: {
    input: z.object({ projectId: trackerProjectId, audience: oracleAudience }).strict(),
    /** `enabled` is reported for the UI Oracle only: the decision Oracle has no switch. */
    output: z.object({ bbProjectId: z.string().nullable(), threadId: z.string().nullable(), mode: z.enum(["test", "autonomous"]), sessionType: oracleSessionTypeSchema, cardProjectId: z.string().nullable(), tier: z.string(), reasoning: oracleReasoningSchema, linkedBbProjectId: z.string().nullable(), enabled: z.boolean().optional() }).strict(),
  },
  /** One value of the per-card type, or the type itself. */
  updateOracleCardSetting: {
    input: z.object({ projectId: trackerProjectId, key: z.enum(["sessionType", "cardProject", "tier", "reasoning"]), value: z.string().max(100).nullable(), audience: oracleAudience }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  updateUiOracleEnabled: {
    input: z.object({ projectId: trackerProjectId, enabled: z.boolean() }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** The model tiers of the linked bb project, as Spawn Gate holds them. */
  listOracleTiers: {
    input: z.object({ projectId: trackerProjectId }).strict(),
    output: z.object({ tiers: z.array(z.object({ name: z.string(), models: z.array(z.string()) }).strict()) }).strict(),
  },
  updateOracleBinding: {
    input: z.object({ projectId: trackerProjectId, bbProjectId: z.string().regex(/^proj_[A-Za-z0-9_-]+$/).nullable(), threadId: z.string().regex(/^thr_[A-Za-z0-9_-]+$/).nullable(), audience: oracleAudience }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  updateOracleMode: {
    input: z.object({ projectId: trackerProjectId, mode: z.enum(["test", "autonomous"]), audience: oracleAudience }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  getAttentionSettings: {
    input: z.object({ projectId: trackerProjectId }).strict(),
    output: settingsSchema,
  },
  updateAttentionManager: {
    input: z.object({ projectId: trackerProjectId, manager: z.string().regex(/^thr_[A-Za-z0-9_-]+$/).nullable() }).strict(),
    output: z.object({ manager: z.string().nullable() }).strict(),
  },
  rotateManager: {
    input: z.object({ projectId: trackerProjectId }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  dismissRotationFailure: {
    input: z.object({ projectId: trackerProjectId }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  revertAttentionManagerClaim: {
    input: z.object({ projectId: trackerProjectId, claimId: z.string().uuid() }).strict(),
    output: z.object({ manager: z.string().nullable() }).strict(),
  },
};
export type AttentionSettings = z.infer<typeof settingsSchema>;
