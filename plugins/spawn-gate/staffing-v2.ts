import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { StartRefusal } from "./refusal";
import { createStaffingV2Attempts } from "./staffing-v2-attempts";
import { boardCapabilitiesV2, claimV2, heldCodesV2, refusedCodesV2,
  staffingDigestV2, startV2Output, type StaffingBindingV2 } from "./staffing-v2-wire";
import type { createFamilyNotices } from "./family-notices";
import type { createQuotaHoldNotices } from "./quota-hold-notices";

type Outcome = z.infer<typeof startV2Output>;
type Started = Extract<Outcome, { status: "started" }>;
type HeldCode = z.infer<typeof heldCodesV2>;
type RefusedCode = z.infer<typeof refusedCodesV2>;
type Dispatch = Pick<Started, "catalogRevision" | "selectionReason"> & {
  actual: Omit<Started["actual"], "hostId" | "environmentId">;
  familyResolution?: Parameters<ReturnType<typeof createFamilyNotices>["note"]>[0];
  expectedHostId?: string;
  expectedEnvironmentId?: string;
};
type ChildEvidence = { threadId: string; hostId: string | null; environmentId: string | null };
type Hooks = { beforeAdmission(tuple: Dispatch): Promise<void>; child(evidence: ChildEvidence): void;
  attached(attachment: Started["attachment"]): void };
type Launch = (binding: StaffingBindingV2, hooks: Hooks, signal: AbortSignal) => Promise<void>;
type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const uncertainty = "The launch may have started. Reconcile this attempt before requesting a replacement.";

export class StaffingV2Hold extends Error {
  constructor(readonly code: HeldCode, message: string) { super(message); }
}
export class StaffingV2Refusal extends Error {
  constructor(readonly code: RefusedCode, message: string) { super(message); }
}

export function requireWorkBoard(context: ExperimentalPluginRpcHandlerContext) {
  const caller = context.experimental_caller;
  if (caller.kind !== "plugin" || caller.pluginId !== "work-board") {
    throw Object.assign(new Error("Only Work Board can access staffing attempts."), { code: "forbidden" });
  }
}

export function createStaffingV2(bb: BbPluginApi, db: Database, launch: Launch,
  notices: Pick<ReturnType<typeof createQuotaHoldNotices>, "note" | "clear">,
  enabled: () => boolean, confirmedNoStart: (attemptId: string) => boolean,
  noteFamily: (resolution: NonNullable<Dispatch["familyResolution"]>) => void = () => {},
  recordGateHold: (binding: StaffingBindingV2, code: HeldCode) => void = () => {},
  unresolvedAdmission: (attemptId: string) => boolean = () => false) {
  const attempts = createStaffingV2Attempts(db);
  attempts.recoverCold(confirmedNoStart);

  function refusal(attemptId: string, claimDigest: string | null, reasonCode: RefusedCode, message: string): Outcome {
    return { attemptId, claimDigest, status: "refused", reasonCode, message };
  }

  async function readClaim(attemptId: string, signal: AbortSignal) {
    const received = await bb.sdk.plugins.callRpc({
      pluginId: "work-board", method: "staffing.claim.get.v2", input: { attemptId }, signal, outputSchema: claimV2,
    });
    const claim = claimV2.parse(received);
    if (claim.status === "missing" || claim.binding.attemptId !== attemptId) {
      throw new StaffingV2Refusal("stale_claim", "Work Board has no exact claim for this attempt.");
    }
    return claim;
  }

  function lookup(attemptId: string) {
    const entry = attempts.get(attemptId);
    if (entry?.outcome.status !== "unknown" || !confirmedNoStart(attemptId)) return entry?.outcome;
    const result = refusal(attemptId, entry.outcome.claimDigest, "gate_refused", "Spawn Gate confirmed no child was started.");
    return attempts.transition(entry, "settled", result) ? result : attempts.get(attemptId)?.outcome;
  }

  function recovered(attemptId: string, evidence: ChildEvidence, attachment: Started["attachment"]) {
    const row = attempts.get(attemptId);
    if (!row) return false;
    const tuple = attempts.dispatch(attemptId) as Dispatch | undefined;
    if (!tuple || (tuple.expectedHostId && evidence.hostId && tuple.expectedHostId !== evidence.hostId) ||
      (tuple.expectedEnvironmentId && evidence.environmentId && tuple.expectedEnvironmentId !== evidence.environmentId)) return false;
    if (row.outcome.status === "started") return attempts.advanceAttachment(attemptId, evidence.threadId, attachment);
    if (row.outcome.status !== "unknown" || !row.outcome.claimDigest) return false;
    const claimDigest = row.outcome.claimDigest;
    return db.transaction(() => {
      const changed = attempts.transition(row, "settled", {
        attemptId, claimDigest, status: "started", threadId: evidence.threadId, attachment,
        actual: { ...tuple.actual, hostId: evidence.hostId, environmentId: evidence.environmentId },
        catalogRevision: tuple.catalogRevision, selectionReason: tuple.selectionReason,
      });
      if (changed && tuple.familyResolution) noteFamily(tuple.familyResolution);
      return changed;
    })();
  }

  async function start(kind: StaffingBindingV2["kind"], { attemptId }: { attemptId: string },
    context: ExperimentalPluginRpcHandlerContext): Promise<Outcome> {
    requireWorkBoard(context);
    const previous = attempts.get(attemptId);
    if (previous && previous.kind !== kind) return refusal(attemptId, null, "stale_claim", "Use the start method for the stored claim kind.");
    const existing = lookup(attemptId);
    const recheckable = existing?.status === "held" && existing.reasonCode !== "above_default_reason_required" ||
      existing?.status === "refused" && existing.claimDigest === null;
    if (existing && !recheckable) return existing;
    if (!enabled()) return existing ?? refusal(attemptId, null, "unsupported", "Staffing v2 dispatch is off in Spawn Gate.");
    const signal = context.experimental_signal;
    try {
      const inventory = await bb.sdk.plugins.list({ signal });
      if (!inventory.plugins.some(peer => peer.id === "work-board" && peer.enabled)) throw new Error("Missing peer");
      boardCapabilitiesV2.parse(await bb.sdk.plugins.callRpc({
        pluginId: "work-board", method: "staffing.capabilities.v2", input: {}, outputSchema: boardCapabilitiesV2, signal,
      }));
    } catch { return existing ?? refusal(attemptId, null, "unsupported", "Work Board staffing v2 capability is unavailable."); }
    if (!attempts.acquire(attemptId, kind, true)) {
      const winner = attempts.get(attemptId)!;
      return winner.kind === kind ? winner.outcome : refusal(attemptId, null, "stale_claim", "Use the start method for the stored claim kind.");
    }

    let row = attempts.get(attemptId)!;
    let initial: StaffingBindingV2 | undefined;
    let tuple: Dispatch | undefined;
    let digest = row.outcome.claimDigest;
    const settle = (result: Outcome, phase: typeof row.phase = "settled", journal: Dispatch | null = null) => {
      if (!attempts.transition(row, phase, result, journal)) throw new Error("Staffing attempt state changed during dispatch.");
      row = attempts.get(attemptId)!;
      return result;
    };
    try {
      const claim = await readClaim(attemptId, signal);
      initial = claim.binding;
      const accepted = staffingDigestV2(initial);
      if (initial.kind !== kind || (digest && accepted !== digest)) {
        throw new StaffingV2Refusal("stale_claim", "The claim does not match this attempt's binding.");
      }
      digest = accepted;
      if (claim.status === "held") {
        return db.transaction(() => {
          notices.clear(attemptId);
          if (unresolvedAdmission(attemptId)) return settle({ attemptId, claimDigest: accepted, status: "unknown", message: uncertainty });
          return settle(refusal(attemptId, accepted, "stale_claim", "Work Board held the exact claim before admission."));
        })();
      }
      const progress = { attemptId, claimDigest: accepted, status: "in_progress" } as const;
      settle(progress, "checking");
      await launch(initial, {
        async beforeAdmission(selected) {
          const latest = await readClaim(attemptId, signal);
          if (latest.status !== "ready" || staffingDigestV2(latest.binding) !== accepted) {
            throw new StaffingV2Refusal("stale_claim", "The ready claim changed during launch preparation.");
          }
          signal.throwIfAborted();
          const { catalogRevision, selectionReason, actual } = selected;
          startV2Output.parse({ ...progress, status: "started", threadId: "pending",
            catalogRevision, selectionReason, actual: { ...actual, hostId: null, environmentId: null }, attachment: "pending" });
          db.transaction(() => {
            settle(progress, "admission", selected);
            notices.clear(attemptId);
          })();
          tuple = selected;
        },
        child(evidence) {
          if (!tuple) throw new Error("Confirmed child has no committed selection.");
          if ((evidence.hostId && tuple.expectedHostId && evidence.hostId !== tuple.expectedHostId) ||
              (evidence.environmentId && tuple.expectedEnvironmentId && evidence.environmentId !== tuple.expectedEnvironmentId)) {
            throw new Error("Confirmed child placement contradicts the attempt.");
          }
          const startedTuple = tuple;
          db.transaction(() => {
            settle({
              attemptId, claimDigest: accepted, status: "started", threadId: evidence.threadId, attachment: "pending",
              actual: { ...startedTuple.actual, hostId: evidence.hostId, environmentId: evidence.environmentId },
              catalogRevision: startedTuple.catalogRevision, selectionReason: startedTuple.selectionReason,
            });
            if (startedTuple.familyResolution) noteFamily(startedTuple.familyResolution);
          })();
        },
        attached(attachment) {
          if (row.outcome.status !== "started") return;
          attempts.advanceAttachment(attemptId, row.outcome.threadId, attachment);
          row = attempts.get(attemptId)!;
        },
      }, signal);
      if (row.outcome.status === "started") return row.outcome;
      throw new Error("Staffing launch did not return a child.");
    } catch (error) {
      if (row.outcome.status === "started") return row.outcome;
      const ambiguousReservation = error instanceof StartRefusal && [
        "project_active_card_admission_unavailable", "project_active_card_launch_unresolved",
      ].includes(error.reasonCode);
      if ((row.phase === "admission" || ambiguousReservation || unresolvedAdmission(attemptId)) && !confirmedNoStart(attemptId)) {
        return settle({ attemptId, claimDigest: digest, status: "unknown", message: uncertainty });
      }
      const code = error instanceof StaffingV2Hold ? error.code
        : error instanceof StartRefusal && error.reasonCode === "project_active_card_limit" ? error.reasonCode
        : error instanceof StartRefusal && ["reason_required", "builder:reason_required"].includes(error.reasonCode)
          ? "above_default_reason_required" : null;
      if (code && digest && row.phase === "checking") {
        const message = error instanceof Error ? error.message : "Staffing is held before admission.";
        const claimDigest = digest;
        return db.transaction(() => {
          if (initial && !(error instanceof StaffingV2Hold)) recordGateHold(initial, code);
          if (code === "quota_unavailable" && initial) notices.note(initial);
          else notices.clear(attemptId);
          return settle({ attemptId, claimDigest, status: "held", reasonCode: code, message });
        })();
      }
      const result = refusal(attemptId, digest, error instanceof StaffingV2Refusal ? error.code : "gate_refused",
        error instanceof StaffingV2Refusal ? error.message : "Spawn Gate could not verify the launch before admission.");
      notices.clear(attemptId);
      return settle(result);
    }
  }

  return { start, recovered, pending: attempts.pending,
    async outcome({ attemptId }: { attemptId: string }, context: ExperimentalPluginRpcHandlerContext) {
      requireWorkBoard(context);
      const entry = attempts.get(attemptId);
      if (entry?.outcome.status === "refused" && entry.outcome.claimDigest === null && !unresolvedAdmission(attemptId)) {
        try {
          const claim = await readClaim(attemptId, context.experimental_signal);
          if (claim.binding.kind === entry.kind) {
            // Bind the durable no-dispatch diagnostic to the verified claim.
            const result = refusal(attemptId, staffingDigestV2(claim.binding),
              claim.status === "held" ? "stale_claim" : entry.outcome.reasonCode,
              claim.status === "held" ? "Work Board held the exact claim before admission." : entry.outcome.message);
            if (attempts.transition(entry, "settled", result)) return result;
          }
        } catch { /* Missing evidence leaves the diagnostic unbound. */ }
      }
      return lookup(attemptId) ?? { attemptId, status: "missing" as const };
    },
  };
}
