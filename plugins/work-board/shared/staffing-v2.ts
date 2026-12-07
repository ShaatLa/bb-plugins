import { z } from "zod";
import { STAFFING_EFFORTS, staffingPair } from "./staffing-pair";
export { staffingPair } from "./staffing-pair";
import { baseBinding, HELD_CODES, launchRole, profileKey, profileTuple } from "./staffing";

const id = z.string().min(1).max(200);
const reason = z.string().trim().min(1).max(2_000);
const catalogChoice = z.object({
  role: launchRole,
  strength: staffingPair.shape.strength,
  efforts: z.array(staffingPair.shape.effort).min(1).refine((values) =>
    values.every((value, index) => index === 0 || STAFFING_EFFORTS.indexOf(values[index - 1]) < STAFFING_EFFORTS.indexOf(value))),
}).strict();

export const staffingCatalogV2 = z.object({
  projectId: id,
  revision: id,
  state: z.enum(["ready", "empty", "unavailable"]),
  choices: z.array(catalogChoice),
}).strict().refine(({ state, choices }) =>
  (state === "ready") === (choices.length > 0) &&
  new Set(choices.map(({ role, strength }) => `${role}:${strength}`)).size === choices.length);

export const STAFFING_GATE_METHODS_V2 = [
  "staffing.catalog.v2", "staffing.start.v2", "staffing.emergency.start.v2", "staffing.outcome.v2",
] as const;
export const STAFFING_BOARD_METHODS_V2 = ["staffing.claim.get.v2"] as const;

export function staffingCapabilitiesV2(methods: readonly string[]) {
  return z.object({
    protocol: z.literal(2),
    methods: z.array(z.string()).length(methods.length).refine((advertised) =>
      new Set(advertised).size === methods.length && methods.every(method => advertised.includes(method))),
  }).strict();
}

export const emergencySelectionV2 = z.discriminatedUnion("kind", [
  staffingPair.extend({ kind: z.literal("pair") }),
  profileTuple.extend({ kind: z.literal("explicit") }),
]);

const binding = z.discriminatedUnion("kind", [
  baseBinding.extend({ kind: z.literal("automatic"), selection: staffingPair }),
  baseBinding.extend({ kind: z.literal("emergency"), actorThreadId: id, reason, selection: emergencySelectionV2 }),
]);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (/[\uD800-\uDFFF]/u.test(value)) throw new Error("Unpaired surrogate in staffing binding");
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("Unsafe integer in staffing binding");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left < right ? -1 : Number(left > right))
      .map(([key, entry]) => `${canonicalJson(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  throw new Error("Invalid JSON value in staffing binding");
}

export const staffingBindingV2 = binding.refine((value) => {
  try {
    canonicalJson(value);
    return true;
  } catch {
    return false;
  }
}, "Staffing bindings require valid Unicode and safe integers");
export type StaffingBindingV2 = z.infer<typeof staffingBindingV2>;

export function staffingBindingJsonV2(value: unknown): string {
  return canonicalJson({ version: 2, binding: staffingBindingV2.parse(value) });
}

export const staffingClaimV2 = z.discriminatedUnion("status", [
  z.object({ status: z.literal("missing") }).strict(),
  z.object({ status: z.literal("held"), binding: staffingBindingV2, reasonCode: z.enum(HELD_CODES), message: z.string() }).strict(),
  z.object({ status: z.literal("ready"), binding: staffingBindingV2 }).strict(),
]);

export const staffingHoldV2 = z.enum([
  "above_default_reason_required", "project_active_card_limit", "catalog_empty",
  "catalog_unavailable", "no_eligible_selection", "quota_unavailable", "quota_exhausted", "capacity_unavailable",
]);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const bound = z.object({ attemptId: id, claimDigest: digest }).strict();
const possiblyUnbound = bound.extend({ claimDigest: digest.nullable() });
const started = bound.extend({
  status: z.literal("started"),
  threadId: id,
  actual: profileTuple.extend({
    tier: profileKey, hostId: id.nullable(), environmentId: id.nullable(), familyKey: id.nullable(),
  }),
  catalogRevision: id.nullable(),
  attachment: z.enum(["pending", "unconfirmed", "confirmed"]),
  selectionReason: z.string().min(1).max(2_000),
});

export const staffingOutcomeV2 = z.discriminatedUnion("status", [
  z.object({ attemptId: id, status: z.literal("missing") }).strict(),
  possiblyUnbound.extend({ status: z.literal("in_progress") }),
  possiblyUnbound.extend({ status: z.literal("unknown"), message: z.string() }),
  possiblyUnbound.extend({
    status: z.literal("refused"),
    reasonCode: z.enum(["unsupported", "stale_claim", "invalid_selection", "gate_refused"]),
    message: z.string(),
  }),
  bound.extend({ status: z.literal("held"), reasonCode: staffingHoldV2, message: z.string() }),
  started,
]).refine((outcome) => outcome.status !== "started" ||
  (outcome.catalogRevision === null) === (outcome.actual.familyKey === null));
export type StaffingOutcomeV2 = z.infer<typeof staffingOutcomeV2>;
