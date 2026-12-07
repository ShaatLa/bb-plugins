import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { attemptInput, SPAWN_GATE } from "../shared/staffing";
import {
  STAFFING_GATE_METHODS_V2, staffingBindingJsonV2, staffingCapabilitiesV2, staffingCatalogV2,
  staffingOutcomeV2, type StaffingBindingV2, type StaffingOutcomeV2,
} from "../shared/staffing-v2";

const READ_MS = 10_000;
const START_MS = 5 * 60_000;
const capabilities = staffingCapabilitiesV2(STAFFING_GATE_METHODS_V2);

export async function readCatalogV2(bb: BbPluginApi, projectId: string) {
  const catalog = await bb.sdk.plugins.callRpc({
    pluginId: SPAWN_GATE, method: "staffing.catalog.v2", input: { projectId },
    outputSchema: staffingCatalogV2, signal: AbortSignal.timeout(READ_MS),
  });
  if (catalog.projectId !== projectId) throw new Error("Spawn Gate returned a staffing catalog for another project");
  return catalog;
}

export function readCapabilitiesV2(bb: BbPluginApi) {
  return bb.sdk.plugins.callRpc({
    pluginId: SPAWN_GATE, method: "staffing.capabilities.v2", input: {},
    outputSchema: capabilities, signal: AbortSignal.timeout(READ_MS),
  });
}

function callAttempt(bb: BbPluginApi, method: string, attemptId: string, timeout: number) {
  return bb.sdk.plugins.callRpc({
    pluginId: SPAWN_GATE, method, input: attemptInput.parse({ attemptId }),
    outputSchema: staffingOutcomeV2, signal: AbortSignal.timeout(timeout),
  });
}

export function readOutcomeV2(bb: BbPluginApi, attemptId: string) {
  return callAttempt(bb, "staffing.outcome.v2", attemptId, READ_MS);
}

export async function startAttemptV2(bb: BbPluginApi, binding: StaffingBindingV2) {
  const method = binding.kind === "emergency" ? "staffing.emergency.start.v2" : "staffing.start.v2";
  const outcome = await callAttempt(bb, method, binding.attemptId, START_MS);
  if (outcome.status === "missing") throw new Error("Spawn Gate returned an outcome-only status to a staffing start");
  return outcome;
}

export const attemptDigestV2 = (binding: StaffingBindingV2) =>
  createHash("sha256").update(staffingBindingJsonV2(binding), "utf8").digest("hex");

type Started = Extract<z.infer<typeof staffingOutcomeV2>, { status: "started" }>;
const attachmentRank = { pending: 0, unconfirmed: 1, confirmed: 2 } as const;

export type VerifiedOutcomeV2 =
  | { kind: "unverified" }
  | { kind: "conflict" }
  | { kind: "unchanged" }
  | { kind: "bound"; outcome: Exclude<StaffingOutcomeV2, { status: "missing" }> };

/**
 * The caller reads the stored binding, digest and first receipt inside its
 * settlement transaction. An authenticated, bound refusal is the peer's
 * assertion of definitive no-start under the v2 contract.
 */
export function verifyOutcomeV2(binding: StaffingBindingV2, digest: string, previous: Started | null, outcome: StaffingOutcomeV2): VerifiedOutcomeV2 {
  if (outcome.attemptId !== binding.attemptId || outcome.status === "missing" || outcome.claimDigest !== digest) {
    return { kind: "unverified" };
  }
  if (outcome.status !== "started") {
    return previous ? { kind: "unchanged" } : { kind: "bound", outcome };
  }

  const explicit = binding.kind === "emergency" && binding.selection.kind === "explicit" ? binding.selection : null;
  if ((outcome.catalogRevision === null) !== Boolean(explicit) ||
      (explicit && (outcome.actual.providerId !== explicit.providerId || outcome.actual.modelId !== explicit.modelId || outcome.actual.effort !== explicit.effort))) {
    return { kind: "conflict" };
  }
  const requested = binding.builderInputs.environment;
  if (requested?.kind === "existing" && outcome.actual.environmentId !== null && outcome.actual.environmentId !== requested.environmentId) {
    return { kind: "conflict" };
  }
  if (previous) {
    const actual = outcome.actual;
    if (previous.threadId !== outcome.threadId || previous.catalogRevision !== outcome.catalogRevision ||
        previous.selectionReason !== outcome.selectionReason ||
        Object.keys(actual).some(key => actual[key as keyof typeof actual] !== previous.actual[key as keyof typeof actual])) {
      return { kind: "conflict" };
    }
    if (attachmentRank[outcome.attachment] <= attachmentRank[previous.attachment]) return { kind: "unchanged" };
  }
  return { kind: "bound", outcome };
}
