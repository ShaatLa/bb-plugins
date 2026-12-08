import type { QuotaObservation } from "../shared/staffing";

/**
 * Every event kind the live code writes to the staffing log, with the shape of its `data` as written. This is the one vocabulary: `appendEvent` only
 * takes a kind and data of this table, and the archive projects each kind exhaustively from it (a kind added here without a projection does not compile).
 * Free texts here (`message`, `detail`) come from peers or errors and are display-only: no export copies them.
 */
import type { StaffingChoice, StaffingPair } from "../shared/staffing-pair";

type Selection = { profile: string } | { pair: StaffingPair };

export interface EventData {
  roles_declared: { roles: { role: string; reason: string }[]; acting: boolean };
  planner_selected: { plannerThreadId: string; reason: string };
  proposal: Selection & { side: "lead" | "planner"; reason: string; heavy?: boolean; catalogRevision: string; quota: QuotaObservation };
  mismatch: { lead: StaffingChoice; planner: StaffingChoice };
  match: Selection & { how: string; reason: string | null };
  decision: Selection & { how: string; reason: string | null };
  override: Selection & { how: string; reason: string | null };
  retry: { reason: string; after: string };
  /** Claim routing: never exported. */
  claim: { attemptId: string; kind: string; roundRevision: number; profile?: string; pair?: StaffingPair };
  hold: { attemptId: string; code: string; message: string; detail?: string };
  refusal: { attemptId: string; kind?: string; code: string; message: string; detail?: string };
  emergency_requested: { attemptId: string; reason: string; selection: unknown; acting: boolean; previous: string };
  /**
   * A logged successor for a started role whose session is gone. `attemptId` is the new attempt (stored as a manual start), `previousAttemptId` and
   * `previousThreadId` the launch it replaces. `roleRevision`, `staleAttachment` and `attachedRow` (the stale attachment the request passed) are local: the claim is read against them and an export drops them.
   */
  successor_requested: { attemptId: string; previousAttemptId: string; previousThreadId: string; reason: string; selection: unknown; acting: boolean; roleRevision: number; staleAttachment: boolean; attachedRow: { id: string; attachedAt: string } | null };
  unknown: { attemptId: string; kind: string; message: string };
  started: { attemptId: string; kind: string; profile: string | null; threadId: string; actual: { providerId: string; modelId: string; effort: string; tier?: string | null }; catalogRevision: string | null; fallbackReason: string | null; attachment: string };
  fallback: { attemptId: string; profile: string | null; reason: string; actual: { providerId: string; modelId: string; effort: string; tier?: string | null } };
  attachment: { attemptId: string; attachment: string };
  /** `holders` (local, never exported) are the sessions whose launch receipts were checked against the agreed variant when the role was counted. */
  fulfilled_elsewhere: { detail: string; holders?: string[] };
  /** A role counted as fulfilled by a session that provably ran another variant is agreed again. Local: never exported or imported. */
  fulfillment_reopened: { detail: string; holders: string[] };
  /**
   * A lead or the manager asked to start the agreed variant after the matching holder left. `released` are the still-attached rows of holders the host showed
   * gone: they stop holding the role while that very row stays as it was (a re-attachment makes a new row). Local: never exported or imported.
   */
  fulfilled_retry_requested: { reason: string; roleRevision: number; released: { threadId: string; linkId: string; attachedAt: string }[] };
  superseded: { cause: string; detail: string };
  outcome: { attemptId: string; version: number; cost: unknown; reviewRounds: unknown };
  outcome_update: { attemptId: string; version: number; cost: unknown; reviewRounds: unknown };
}
export type EventKind = keyof EventData;

export const EVENT_KINDS = [
  "roles_declared", "planner_selected", "proposal", "mismatch", "match", "decision", "override", "retry", "claim", "hold", "refusal", "emergency_requested", "successor_requested",
  "unknown", "started", "fallback", "attachment", "fulfilled_elsewhere", "fulfillment_reopened", "fulfilled_retry_requested", "superseded", "outcome", "outcome_update",
] as const satisfies readonly EventKind[];
// Compile-time: the list names every kind of the table.
const complete: Exclude<EventKind, (typeof EVENT_KINDS)[number]> extends never ? true : never = true;
void complete;

/** Outcome entries are versioned per attempt: the first is the `outcome` event, every later one an `outcome_update`. */
export const outcomeEventKind = (version: number): "outcome" | "outcome_update" => (version === 1 ? "outcome" : "outcome_update");
