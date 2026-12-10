import { createHash } from "node:crypto";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { tierName } from "./tiers";
import { StartRefusal } from "./refusal";

const id = z.string().min(1).max(200);
const reason = z.string().trim().min(1).max(2_000);
const effort = z.string().regex(/^[a-z0-9_-]{1,32}$/);
export const profileTuple = z.object({
  providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/),
  modelId: z.string().min(1).max(300).regex(/^\S+$/),
  effort,
}).strict();
const selection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile"), profileKey: tierName }).strict(),
  profileTuple.extend({ kind: z.literal("explicit") }),
]);
const builderInputs = z.object({
  task: z.string().trim().min(1).max(102_400),
  boundary: z.string().max(20_000).optional(),
  consumers: z.string().max(20_000).optional(),
  brief: z.string().refine(value => Buffer.byteLength(value, "utf8") <= 102_400 && !/[\uD800-\uDFFF]/u.test(value)).optional(),
  planPart: z.object({
    selector: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
    planVersion: z.number().int().positive(),
  }).strict().optional(),
  environment: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("existing"), environmentId: id }).strict(),
    z.object({ kind: z.literal("worktree"), baseBranch: z.string().min(1).max(1024).optional() }).strict(),
  ]).optional(),
}).strict();
export const staffingBindingFields = z.object({
  attemptId: id, projectId: id, taskId: id, roundId: id, roundRevision: z.number().int().positive(),
  role: tierName, parentThreadId: id, builderInputs, aboveDefaultReason: z.string().trim().max(2_000).optional(),
}).strict();
const claimBinding = z.discriminatedUnion("kind", [
  staffingBindingFields.extend({ kind: z.literal("automatic"), profileKey: tierName }),
  staffingBindingFields.extend({ kind: z.literal("emergency"), actorThreadId: id, reason, selection }),
]);
export type StaffingBinding = z.infer<typeof claimBinding>;
export type ProfileTuple = z.infer<typeof profileTuple>;
const claim = z.discriminatedUnion("status", [
  z.object({ status: z.literal("missing") }).strict(),
  z.object({
    status: z.literal("held"), binding: claimBinding,
    reasonCode: z.enum(["staffing_disabled", "stale_claim", "plan_not_approved", "recap_not_approved",
      "dependency_blocked", "queue_blocked", "role_filled", "parent_unavailable"]),
    message: z.string(),
  }).strict(),
  z.object({ status: z.literal("ready"), binding: claimBinding }).strict(),
]);
export const attemptInput = z.object({ attemptId: id }).strict();
const attempt = attemptInput.shape;
const refusedCodes = z.enum(["unsupported", "stale_claim", "profile_unavailable", "profile_invalid", "gate_refused", "no_valid_equivalent"]);
const refused = z.object({ ...attempt, status: z.literal("refused"), reasonCode: refusedCodes, message: z.string() }).strict();
const held = z.object({ ...attempt, status: z.literal("held"), reasonCode: z.enum(["above_default_reason_required", "project_active_card_limit"]), message: z.string() }).strict();
const progress = z.object({ ...attempt, status: z.literal("in_progress") }).strict();
const unknown = z.object({ ...attempt, status: z.literal("unknown"), message: z.string() }).strict();
export const admittedLaunch = z.object({
  actual: profileTuple.extend({ tier: tierName }),
  catalogRevision: id, fallbackReason: z.string().max(2_000).optional(),
}).strict();
const started = admittedLaunch.extend({
  ...attempt, status: z.literal("started"), threadId: z.string().min(1),
  attachment: z.enum(["pending", "confirmed", "unconfirmed"]),
});
export const staffingStartOutput = z.discriminatedUnion("status", [progress, refused, held, unknown, started]);
export const staffingOutcomeOutput = z.discriminatedUnion("status", [
  z.object({ ...attempt, status: z.literal("missing") }).strict(), progress, refused, held, unknown, started,
]);
type Outcome = z.infer<typeof staffingStartOutput>;
type Started = z.infer<typeof started>;
type RefusedCode = z.infer<typeof refusedCodes>;

export class StaffingRefusal extends Error {
  constructor(readonly code: RefusedCode, message: string) { super(message); }
}

export function staffingDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface StaffingHooks {
  beforeAdmission(result: z.infer<typeof admittedLaunch>, placement?: { hostId?: string; environmentId?: string }): Promise<void>;
  child(threadId: string, placement?: { hostId: string | null; environmentId: string | null }): void;
  attached(confirmed: boolean): void;
}

type Launch = (binding: StaffingBinding, hooks: StaffingHooks, signal: AbortSignal) => Promise<void>;
type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const uncertainty = "The launch may have started. Reconcile this attempt before requesting a replacement.";

export function createStaffing(bb: BbPluginApi, db: Database, launch: Launch,
  confirmedNoStart: (attemptId: string) => boolean = () => false,
  dispatchEnabled: () => boolean = () => true) {
  const noStart = (attemptId: string): Outcome => ({ attemptId, status: "refused", reasonCode: "gate_refused",
    message: "Spawn Gate confirmed that this attempt did not start a child." });
  db.exec(`CREATE TABLE IF NOT EXISTS staffing_receipts_v1 (
    attempt_id TEXT PRIMARY KEY, phase TEXT NOT NULL, bound_digest TEXT, outcome TEXT NOT NULL
  );`);
  const recover = db.prepare("SELECT attempt_id AS attemptId, phase FROM staffing_receipts_v1 WHERE phase IN ('checking', 'admission')").all() as { attemptId: string; phase: "checking" | "admission" }[];
  const save = db.prepare("UPDATE staffing_receipts_v1 SET phase = ?, outcome = ? WHERE attempt_id = ?");
  const get = db.prepare("SELECT outcome FROM staffing_receipts_v1 WHERE attempt_id = ?");
  const insert = db.prepare("INSERT OR IGNORE INTO staffing_receipts_v1 VALUES (?, 'checking', NULL, ?)");
  db.exec("CREATE TABLE IF NOT EXISTS staffing_admitted_tuple_v1 (attempt_id TEXT PRIMARY KEY, receipt TEXT NOT NULL)");
  const tuple = db.prepare<[string], { receipt: string }>("SELECT receipt FROM staffing_admitted_tuple_v1 WHERE attempt_id = ?");
  const saveTuple = db.prepare<[string, string]>("INSERT OR IGNORE INTO staffing_admitted_tuple_v1 VALUES (?, ?)");
  const retryCap = db.prepare<[string, string, string]>(`UPDATE staffing_receipts_v1 SET phase = 'checking', outcome = ?
    WHERE attempt_id = ? AND phase = 'settled' AND outcome = ?`);
  const bound = db.prepare<[string], { bound_digest: string | null }>("SELECT bound_digest FROM staffing_receipts_v1 WHERE attempt_id = ?");
  const bind = db.prepare("UPDATE staffing_receipts_v1 SET bound_digest = ? WHERE attempt_id = ? AND phase = 'checking'");
  for (const { attemptId, phase } of recover) {
    const outcome: Outcome = phase === "admission"
      ? confirmedNoStart(attemptId) ? noStart(attemptId) : { attemptId, status: "unknown", message: uncertainty }
      : { attemptId, status: "refused", reasonCode: "gate_refused", message: "Spawn Gate restarted before admission. Request a new attempt." };
    save.run("settled", JSON.stringify(outcome), attemptId);
  }
  function lookup(attemptId: string) {
    const row = get.get(attemptId) as { outcome: string } | undefined;
    if (!row) return;
    const outcome = staffingStartOutput.parse(JSON.parse(row.outcome));
    if (outcome.status !== "unknown" || !confirmedNoStart(attemptId)) return outcome;
    const settled = noStart(attemptId);
    save.run("settled", JSON.stringify(settled), attemptId);
    return settled;
  }
  function authorize(context: ExperimentalPluginRpcHandlerContext) {
    const caller = context.experimental_caller;
    if (caller.kind !== "plugin" || caller.pluginId !== "work-board") {
      throw Object.assign(new Error("Only Work Board can access staffing attempts."), { code: "forbidden" });
    }
  }
  async function ready(attemptId: string, signal: AbortSignal) {
    let result: z.infer<typeof claim>;
    try {
      result = await bb.sdk.plugins.callRpc({
        pluginId: "work-board", method: "staffing.claim.get.v1", input: { attemptId }, outputSchema: claim, signal,
      });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error &&
        "status" in error && error.status === 404 && error.code === "unknown_method") {
        throw new StaffingRefusal("unsupported", "Work Board does not support verified staffing claims.");
      }
      throw error;
    }
    if (result.status === "missing" || result.binding.attemptId !== attemptId) {
      throw new StaffingRefusal("stale_claim", "Work Board has no current claim for this attempt.");
    }
    if (result.status === "held") {
      const code = result.reasonCode === "staffing_disabled" ? "unsupported"
        : result.reasonCode === "stale_claim" ? "stale_claim" : "gate_refused";
      throw new StaffingRefusal(code, `Work Board held the claim (${result.reasonCode}).`);
    }
    return result.binding;
  }
  async function start(kind: StaffingBinding["kind"], { attemptId }: z.infer<typeof attemptInput>, context: ExperimentalPluginRpcHandlerContext): Promise<Outcome> {
    authorize(context);
    const signal = context.experimental_signal;
    if (!dispatchEnabled()) return lookup(attemptId) ?? {
      attemptId, status: "refused", reasonCode: "unsupported", message: "New staffing v1 dispatch is off after the v2 cutover.",
    };
    // A missing receiver or disconnected caller has not touched admission.
    // Once the attempt is claimed, only the winner can advance its phase.
    const pending = { attemptId, status: "in_progress" } as const;
    if (!insert.run(attemptId, JSON.stringify(pending)).changes) {
      const current = lookup(attemptId)!;
      if (current.status !== "held" || current.reasonCode !== "project_active_card_limit") return current;
      if (!retryCap.run(JSON.stringify(pending), attemptId, JSON.stringify(current)).changes) return lookup(attemptId)!;
    }
    let admitted: z.infer<typeof admittedLaunch> | undefined;
    let child: Started | undefined;
    const finish = (result: Outcome, phase = "settled") => {
      save.run(phase, JSON.stringify(result), attemptId);
      return result;
    };
    try {
      const initial = await ready(attemptId, signal);
      if (initial.kind !== kind) throw new StaffingRefusal("stale_claim", "This claim belongs to a different launch method.");
      const digest = staffingDigest(initial);
      const previous = bound.get(attemptId)?.bound_digest;
      if (previous && previous !== digest) throw new StaffingRefusal("stale_claim", "The staffing claim changed during launch preparation.");
      bind.run(digest, attemptId);
      await launch(initial, {
        async beforeAdmission(result) {
          const verified = admittedLaunch.parse(result);
          const latest = await ready(attemptId, signal);
          if (staffingDigest(latest) !== digest) throw new StaffingRefusal("stale_claim", "The staffing claim changed during launch preparation.");
          signal.throwIfAborted();
          if (!dispatchEnabled()) throw new StaffingRefusal("unsupported", "Staffing v1 dispatch is off after the v2 cutover.");
          db.transaction(() => {
            saveTuple.run(attemptId, JSON.stringify(verified));
            finish(pending, "admission");
          })();
          admitted = verified;
        },
        child(threadId) {
          if (!admitted) throw new Error("The confirmed child has no pre-admission receipt.");
          child = { ...admitted, attemptId, threadId, status: "started", attachment: "pending" };
          finish(child);
        },
        attached(confirmed) {
          if (child) {
            child = { ...child, attachment: confirmed ? "confirmed" : "unconfirmed" };
            finish(child);
          }
        },
      }, signal);
      if (!child) throw new Error("Staffing launch did not return a child.");
      return child;
    } catch (error) {
      if (child) return finish({ ...child, attachment: "unconfirmed" });
      if (admitted) return finish(confirmedNoStart(attemptId) ? noStart(attemptId) :
        { attemptId, status: "unknown", message: uncertainty });
      if (error instanceof StartRefusal && error.reasonCode === "project_active_card_limit") {
        return finish({ attemptId, status: "held", reasonCode: "project_active_card_limit", message: error.message });
      }
      if (error instanceof StartRefusal && ["reason_required", "builder:reason_required"].includes(error.reasonCode)) {
        return finish({ attemptId, status: "held", reasonCode: "above_default_reason_required", message: "Add an above-default reason to the settled role decision." });
      }
      const code = error instanceof StaffingRefusal ? error.code : "gate_refused";
      const message = error instanceof StaffingRefusal ? error.message
        : error instanceof StartRefusal ? `Spawn Gate launch policy refused (${error.reasonCode}).` : "Spawn Gate could not verify the launch before admission.";
      return finish({ attemptId, status: "refused", reasonCode: code, message });
    }
  }
  return {
    start,
    recovered(attemptId: string, threadId: string, confirmed: boolean) {
      const record = tuple.get(attemptId);
      if (!record) return;
      const previous = lookup(attemptId);
      if (previous?.status === "started" && previous.threadId !== threadId) return;
      const actual = admittedLaunch.parse(JSON.parse(record.receipt));
      save.run("settled", JSON.stringify({ ...actual, attemptId, status: "started", threadId,
        attachment: confirmed ? "confirmed" : "pending" }), attemptId);
    },
    outcome({ attemptId }: z.infer<typeof attemptInput>, context: ExperimentalPluginRpcHandlerContext) {
      authorize(context);
      return lookup(attemptId) ?? { attemptId, status: "missing" as const };
    },
  };
}
