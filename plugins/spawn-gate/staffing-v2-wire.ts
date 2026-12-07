import { createHash } from "node:crypto";
import { z } from "zod";
import { profileTuple, staffingBindingFields } from "./staffing";
import { tierName } from "./tiers";
import { requestedEffort, strength } from "./selection-values";
export { requestedEffort, strength } from "./selection-values";

const id = z.string().min(1).max(200);
export const pair = z.strictObject({ strength, effort: requestedEffort });
const emergencySelection = z.discriminatedUnion("kind", [
  pair.extend({ kind: z.literal("pair") }),
  profileTuple.extend({ kind: z.literal("explicit") }),
]);

function canonical(value: unknown): string {
  if (typeof value === "string" && /[\uD800-\uDFFF]/u.test(value)) throw new Error("Unpaired surrogate");
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("Unsafe integer");
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).filter(([, field]) => field !== undefined);
    const entries = new Map(fields);
    return `{${[...entries.keys()].sort().map(key => `${canonical(key)}:${canonical(entries.get(key))}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const launchRole = z.enum(["executor", "designer", "qa"]);
const bindingFieldsV2 = staffingBindingFields.extend({ role: launchRole });

export const bindingV2 = z.discriminatedUnion("kind", [
  bindingFieldsV2.extend({ kind: z.literal("automatic"), selection: pair }),
  bindingFieldsV2.extend({
    kind: z.literal("emergency"), actorThreadId: id, reason: z.string().trim().min(1).max(2_000),
    selection: emergencySelection,
  }),
]).superRefine((value, ctx) => {
  try { canonical(value); }
  catch {
    ctx.addIssue({ code: "custom", message: "Invalid Unicode or unsafe integer in staffing binding." });
  }
});
export type StaffingBindingV2 = z.infer<typeof bindingV2>;

export function staffingDigestV2(value: StaffingBindingV2) {
  return createHash("sha256").update(canonical({ version: 2, binding: bindingV2.parse(value) }), "utf8").digest("hex");
}

export const claimV2 = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("missing") }),
  z.strictObject({
    status: z.literal("held"), binding: bindingV2,
    reasonCode: z.enum(["staffing_disabled", "stale_claim", "plan_not_approved", "recap_not_approved",
      "dependency_blocked", "queue_blocked", "role_filled", "parent_unavailable"]),
    message: z.string(),
  }),
  z.strictObject({ status: z.literal("ready"), binding: bindingV2 }),
]);

const claimDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const heldCodesV2 = z.enum(["above_default_reason_required", "project_active_card_limit",
  "catalog_empty", "catalog_unavailable", "no_eligible_selection", "quota_unavailable",
  "quota_exhausted", "capacity_unavailable"]);
export const refusedCodesV2 = z.enum(["unsupported", "stale_claim", "invalid_selection", "gate_refused"]);

const started = z.strictObject({
  attemptId: id, status: z.literal("started"), claimDigest, threadId: id,
  actual: profileTuple.extend({ tier: tierName, hostId: id.nullable(),
    environmentId: id.nullable(), familyKey: id.nullable() }),
  catalogRevision: id.nullable(), attachment: z.enum(["pending", "unconfirmed", "confirmed"]),
  selectionReason: z.string().min(1).max(2_000),
}).refine(value => (value.catalogRevision === null) === (value.actual.familyKey === null),
  "Catalog revision and family must both describe catalog selection or both be null.");
const variants = [
  z.strictObject({ attemptId: id, status: z.literal("in_progress"), claimDigest: claimDigest.nullable() }),
  z.strictObject({ attemptId: id, status: z.literal("unknown"), claimDigest: claimDigest.nullable(), message: z.string() }),
  z.strictObject({ attemptId: id, status: z.literal("held"), claimDigest, reasonCode: heldCodesV2, message: z.string() }),
  z.strictObject({ attemptId: id, status: z.literal("refused"), claimDigest: claimDigest.nullable(),
    reasonCode: refusedCodesV2, message: z.string() }),
  started,
] as const;
export const startV2Output = z.discriminatedUnion("status", variants);
export const outcomeV2Output = z.discriminatedUnion("status", [
  z.strictObject({ attemptId: id, status: z.literal("missing") }), ...variants,
]);

export const catalogV2 = z.strictObject({
  projectId: id, revision: id, state: z.enum(["ready", "empty", "unavailable"]),
  choices: z.array(z.strictObject({
    role: launchRole, strength,
    efforts: z.array(requestedEffort).min(1),
  })),
}).refine(({ state, choices }) => (state === "ready") === (choices.length > 0) &&
  new Set(choices.map(choice => `${choice.role}:${choice.strength}`)).size === choices.length &&
  choices.every(({ efforts }) => efforts.every((effort, index) =>
    index === 0 || requestedEffort.options.indexOf(efforts[index - 1]) < requestedEffort.options.indexOf(effort))));

export const staffMethodsV2 = ["staffing.catalog.v2", "staffing.start.v2",
  "staffing.emergency.start.v2", "staffing.outcome.v2"] as const;
export const capabilitiesV2Input = z.strictObject({});
export const gateCapabilitiesV2 = z.strictObject({
  protocol: z.literal(2),
  methods: z.array(z.enum(staffMethodsV2)).length(staffMethodsV2.length)
    .refine(methods => new Set(methods).size === staffMethodsV2.length),
});
export const boardCapabilitiesV2 = z.strictObject({
  protocol: z.literal(2), methods: z.tuple([z.literal("staffing.claim.get.v2")]),
});
