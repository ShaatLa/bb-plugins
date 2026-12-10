import { createHash } from "node:crypto";
import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ActiveCardRecord, createActiveCardLedger, OperatorCloseRecord, OperatorGrantPair } from "./active-card-ledger";
import { createActiveCards } from "./active-cards";
import { admittedLaunch, staffingStartOutput } from "./staffing";

/**
 * One-time operator close of a few exact launch attempts the owner approved by name.
 *
 * It is not a general path. The attempts, the owner decision and its option come from one local grant that
 * Work Board installs once, on the manager's verified authority, and that can never be replaced, edited or read back; no
 * request can add to it. Only the authenticated Work Board plugin can call the
 * method, every request is compared field for field with the grant, and an attempt ends only as `child_stopped` with the
 * historical child kept. It never attaches a role, never records `no_start` and never changes any other launch or the
 * settle format.
 */
const id = z.string().min(1).max(200);
const thread = z.string().regex(/^thr_[a-z0-9]+$/);
const time = z.iso.datetime();
const label = z.string().regex(/^[a-z0-9:_.-]{1,80}$/);

/** The one-time install of the local approval: one owner decision and at most three exact attempts, at most one Staffing v1. */
export const operatorCloseGrantInput = z.object({
  decisionId: id, decisionRevision: z.number().int().positive(), optionId: id, operatorThreadId: thread,
  pairs: z.array(z.object({
    taskKey: id, attemptId: id, reservationId: id, childThreadId: thread, workBoardProjectId: id,
  }).strict()).min(1).max(3),
}).strict();
export const operatorCloseGrantOutput = z.union([
  z.object({ status: z.enum(["installed", "present"]), pairs: z.number().int().min(1).max(3) }).strict(),
  z.object({ status: z.literal("held"), message: z.string().max(600), retryable: z.boolean() }).strict(),
]);

/** A time Work Board or Spawn Gate recorded, with a short label of the record it was read from. */
const fact = z.object({ at: time.nullable(), source: label }).strict().refine(value => value.at !== null || value.source === "not-recorded");
const notRecorded = { at: null, source: "not-recorded" } as const;
const factNames = ["attachedAt", "finalMessageAt", "detachedMissingAt"] as const;
export const operatorCloseInput = z.object({
  // `verify` reads and writes nothing; `close` spends the approval and finishes the close.
  phase: z.enum(["verify", "close"]),
  decisionId: id, decisionRevision: z.number().int().positive(), optionId: id,
  operatorThreadId: thread,
  taskId: id, taskKey: id, workBoardProjectId: id, bbProjectId: id, parentThreadId: thread, role: id,
  attemptId: id, reservationId: id, childThreadId: thread,
  // The ledger's dispatch marker of this exact attempt, as `verify` returned it; `close` must carry it.
  expectedDispatchAt: time.optional(),
  // The current verified lead or manager resuming an unfinished close; absent for the original operator. Audit only.
  resumedBy: thread.optional(),
  // Stored in the audit, never used as proof, and never alone a reason to stop: a time nobody recorded is `{ at: null, source:
  // "not-recorded" }`, as is a missing key. They are the first time the child was attached (its exact creation time is not
  // recorded), the completed turn and the missing detach. Spawn Gate adds its own dispatch marker and the events it recorded.
  facts: z.object({ attachedAt: fact.optional(), finalMessageAt: fact.optional(), detachedMissingAt: fact.optional() }).strict(),
}).strict().refine(value => value.phase === "verify" || value.expectedDispatchAt !== undefined);
export const operatorCloseOutput = z.union([
  z.object({ status: z.enum(["verified", "closed"]), attemptId: id, reservationId: id, childThreadId: thread, dispatchAt: time }).strict(),
  z.object({ status: z.literal("held"), message: z.string().max(600), retryable: z.boolean() }).strict(),
]);
type Input = z.infer<typeof operatorCloseInput>;
type Output = z.infer<typeof operatorCloseOutput>;

/** A reserve call lasts at most ten seconds; a row older than this process and this margin has no call awaiting it. */
const reserveMargin = 30_000;
/** How long after the dispatch marker a spawn error event still corroborates the same launch. */
const spawnErrorWindow = 5 * 60_000;
const activePhases = new Set(["reserved", "off", "dispatching", "unknown", "child_confirmed", "no_start"]);

/** A result, not an error: nothing is spent or released; `retryable` says whether the same call can later succeed. */
class Held extends Error {
  constructor(readonly retryable: boolean, reasonCode: string, message: string) { super(`${reasonCode}: ${message}`.slice(0, 600)); }
}
class Pending extends Held {
  constructor(reasonCode: "read_unavailable" | "wb_version_unreadable" | "settle_pending" | "local_pending", message: string) { super(true, reasonCode, message); }
}
const refuse = (code: "conflict" | "forbidden", reasonCode: string, message: string) => code === "conflict"
  ? new Held(false, reasonCode, message)
  : new experimental_PluginRpcRefusal({ code, message: `${reasonCode}: ${message}` });
/** Every existing-record path compares the whole immutable identity, the operator and the pinned tracker. */
const sameRequest = (record: OperatorCloseRecord, input: Input) =>
  record.operator === input.operatorThreadId && record.decisionId === input.decisionId && record.decisionRevision === input.decisionRevision &&
  record.optionId === input.optionId && record.childId === input.childThreadId && record.taskId === input.taskId &&
  record.cardKey === input.taskKey && record.workBoardProjectId === input.workBoardProjectId && record.bbProjectId === input.bbProjectId &&
  record.parentThreadId === input.parentThreadId && record.role === input.role;
/** The one explicit "nothing released" answer: Work Board's strictly shaped `held` receipt. */
const heldShape = z.object({ status: z.literal("held"), reasonCode: z.string().min(1).max(100), message: z.string().max(2_000), retryable: z.boolean(),
  occupied: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() }).strict();
const closeRefusedPrefix = "close_refused: ";
/** The first Work Board release that routes the tagged settle and keeps the operator-close claim and marker. */
const approvedWorkBoard = { major: 0, minor: 185, patch: 0 };
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
/** A strict semver release at or above the floor; any pre-release is rejected. */
const approvedWorkBoardVersion = (version: string) => {
  const parts = semver.exec(version);
  // A preliminary version is never approved, whatever its number; build metadata of a release is fine.
  if (!parts || parts[4]) return false;
  const [major, minor, patch] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const floor = approvedWorkBoard;
  if (major !== floor.major) return major > floor.major;
  if (minor !== floor.minor) return minor > floor.minor;
  return patch >= floor.patch;
};
const hostCode = (error: unknown) => typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Ledger = ReturnType<typeof createActiveCardLedger>;
interface Pins { tupleDigest: string; receiptDigest: string }
interface Staged extends Pins { recover: boolean; previous: "unknown" | "started"; attachment: string | null; expected: string }
type RecordedEvent = { at: string | null; matched: number };
const notRecordedEvent: RecordedEvent = { at: null, matched: 0 };
interface Evaluated { row: ActiveCardRecord; staffing: Staged | null; spawnError: { spawnError: RecordedEvent; dispatchFailure: RecordedEvent } | null }
type Pair = OperatorGrantPair;

export function createOperatorClose(bb: BbPluginApi, db: Database, ledger: Ledger,
  recovered: (attemptId: string, threadId: string, confirmed: boolean) => void) {
  const { sdk } = bb;
  const peer = createActiveCards(sdk);
  /**
   * The host reports which Work Board is installed: the close needs the approved release, because a rolled-back one would answer the tag as an
   * ordinary settle. Before a send nothing has been written or sent. After a send (`answered`), the settle was sent and its answer is not acted
   * on: the record, its send count and the fence stay, and the same call converges later, so the hold says what was received and claims no more.
   */
  const requireApprovedWorkBoard = async (signal: AbortSignal, answered?: "released" | "refused") => {
    let reason: "wb_version_unreadable" | "wb_version_unapproved" | undefined;
    try {
      const plugins = await sdk.plugins.list({ signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      const peerPlugin = plugins?.plugins?.find(entry => entry.id === "work-board");
      if (!peerPlugin?.enabled || typeof peerPlugin.version !== "string" || !approvedWorkBoardVersion(peerPlugin.version)) reason = "wb_version_unapproved";
    } catch { reason = "wb_version_unreadable"; }
    if (!reason) return;
    const state = reason === "wb_version_unreadable" ? "could not be read" : "is missing, disabled or not the approved release";
    if (answered === "released") {
      throw new Held(true, reason, `The settle was sent and Work Board answered with the exact released receipt, but the Work Board version ${state}, so nothing was written locally: the close is not finished and the launch stays fenced. Replay the same call once the approved version is back.`);
    }
    if (answered === "refused") {
      throw new Held(true, reason, `The settle was sent and Work Board answered close_refused, but the Work Board version ${state}, so the answer is not acted on and no release is claimed: the launch stays fenced. Replay the same call once the approved version is back.`);
    }
    if (reason === "wb_version_unreadable") throw new Pending("wb_version_unreadable", "The host did not report the Work Board version; nothing is written or sent. Retry the same call.");
    throw refuse("conflict", "wb_version_unapproved", "Work Board is missing, disabled or older than the approved release; nothing is written or sent.");
  };
  const now = () => new Date().toISOString();
  const inFlight = new Set<string>();

  /** The admitted fields a started receipt must carry, in one fixed order. */
  const admittedFields = (value: z.infer<typeof admittedLaunch>) => JSON.stringify({ actual: {
    providerId: value.actual.providerId, modelId: value.actual.modelId, effort: value.actual.effort, tier: value.actual.tier,
  }, catalogRevision: value.catalogRevision, fallbackReason: value.fallbackReason ?? null });

  /** Reads and validates the original admitted tuple and the settled receipt of one Staffing v1 attempt. */
  function stagedStaffing(attemptId: string, childId: string): Staged {
    const unverifiable = (why: string) => refuse("conflict", "staffing_tuple_unverifiable",
      `The original admitted Staffing v1 record is ${why}; nothing was reconstructed and nothing was written.`);
    const tuple = db.prepare<[string], { receipt: string }>("SELECT receipt FROM staffing_admitted_tuple_v1 WHERE attempt_id = ?").get(attemptId);
    if (!tuple) throw unverifiable("missing");
    let admitted: z.infer<typeof admittedLaunch>;
    try { admitted = admittedLaunch.parse(JSON.parse(tuple.receipt)); } catch { throw unverifiable("unreadable"); }
    const stored = db.prepare<[string], { phase: string; bound: string | null; outcome: string }>("SELECT phase, bound_digest AS bound, outcome FROM staffing_receipts_v1 WHERE attempt_id = ?").get(attemptId);
    if (!stored) throw unverifiable("without a receipt row");
    if (stored.phase !== "settled") throw unverifiable(`paired with a receipt that is still ${stored.phase}`);
    // The original binding digest must exist and have its original shape; it is never hashed as empty or invented.
    if (stored.bound === null || !/^[0-9a-f]{64}$/.test(stored.bound)) throw unverifiable("paired with a receipt that has no valid original binding digest");
    let receipt: z.infer<typeof staffingStartOutput>;
    try { receipt = staffingStartOutput.parse(JSON.parse(stored.outcome)); } catch { throw unverifiable("paired with an unreadable receipt"); }
    if (receipt.attemptId !== attemptId) throw refuse("conflict", "staffing_receipt_foreign", "The staffing receipt names another attempt.");
    const pins = { tupleDigest: digest(tuple.receipt), receiptDigest: digest(`${stored.phase}|${stored.bound ?? ""}|${stored.outcome}`) };
    // What the receipt must look like once it is recovered: the admitted fields, this attempt and the historical child.
    const expected = JSON.stringify({ ...JSON.parse(admittedFields(admitted)), attemptId, status: "started", threadId: childId, attachment: "pending" });
    if (receipt.status === "started") {
      if (receipt.threadId !== childId) throw refuse("conflict", "staffing_child_mismatch", "The staffing receipt already names a different child.");
      if (admittedFields(receipt) !== admittedFields(admitted)) {
        throw refuse("conflict", "staffing_receipt_mismatch", "The started receipt differs from the original admitted tuple.");
      }
      return { ...pins, recover: false, previous: "started", attachment: receipt.attachment, expected };
    }
    if (receipt.status !== "unknown") throw refuse("conflict", "staffing_receipt_state", `The staffing receipt is ${receipt.status}, not unknown.`);
    return { ...pins, recover: true, previous: "unknown", attachment: null, expected };
  }

  /** The receipt as it must read after a recovery: the admitted fields, this attempt and the historical child, pending. */
  function recoveredReceiptHolds(attemptId: string, expected: string) {
    const stored = db.prepare<[string], { outcome: string }>("SELECT outcome FROM staffing_receipts_v1 WHERE attempt_id = ?").get(attemptId);
    const receipt = stored && staffingStartOutput.parse(JSON.parse(stored.outcome));
    if (!receipt || receipt.status !== "started") return false;
    const fields = JSON.parse(admittedFields(receipt)) as object;
    return JSON.stringify({ ...fields, attemptId: receipt.attemptId, status: receipt.status, threadId: receipt.threadId, attachment: receipt.attachment }) === expected;
  }

  /** The evidence pinned at authorization still reads the same. */
  function pinsHold(record: OperatorCloseRecord) {
    if (record.staffing === null) return true;
    const pinned = JSON.parse(record.staffing) as Pins;
    const current = stagedStaffing(record.attemptId, record.childId);
    return current.tupleDigest === pinned.tupleDigest && current.receiptDigest === pinned.receiptDigest;
  }

  /** Reads only this plugin's own ledger, tokens and staffing records; runs synchronously so it can sit inside a transaction. */
  function evaluate(input: Input, pair: Pair): Evaluated {
    const row = ledger.byReservation(input.attemptId, input.reservationId);
    if (!row) throw refuse("conflict", "row_missing", "No launch row matches this attempt and reservation.");
    if (row.taskId !== input.taskId || row.bbProjectId !== input.bbProjectId || row.cardKey !== input.taskKey ||
        row.parentThreadId !== input.parentThreadId || row.role !== input.role) {
      throw refuse("conflict", "binding_changed", "The launch row belongs to a different card or project than the request.");
    }
    // The dispatch marker is the fixed point WB orders the child's first sighting against; it must exist and match the request.
    if (!row.dispatchAt) throw refuse("conflict", "dispatch_marker_missing", "The launch row has no dispatch marker.");
    if (input.expectedDispatchAt !== undefined && input.expectedDispatchAt !== row.dispatchAt) throw refuse("conflict", "binding_changed", "The request names another dispatch marker than the launch row.");
    // The identity the grant pinned from this ledger row when it was installed.
    if (row.localId !== pair.localId || row.requestDigest !== pair.requestDigest || row.taskId !== pair.taskId ||
        row.bbProjectId !== pair.bbProjectId || row.parentThreadId !== pair.parentThreadId || row.role !== pair.role) {
      throw refuse("conflict", "binding_changed", "The launch row is not the one the approval pinned.");
    }
    const staffed = row.localId.startsWith("staffing");
    if (pair.staffing ? row.localId !== `staffing:${row.attemptId}` : staffed) {
      throw refuse("conflict", "row_kind", "The launch row is not the kind of launch this approval names.");
    }
    if (row.phase !== "unknown" || row.childId !== null) {
      throw refuse("conflict", "state_changed", `The launch row is ${row.phase}${row.childId ? " with a child" : ""}, not unknown without a child.`);
    }
    const liveToken = db.prepare<[string, number], { one: number }>("SELECT 1 AS one FROM tokens WHERE digest = ? AND expires > ?");
    const live = (tokenDigest: string | null) => tokenDigest !== null && liveToken.get(tokenDigest, Date.now()) !== undefined;
    if (live(row.tokenDigest)) throw refuse("conflict", "admission_live", "The attempt's admission token is still valid.");
    const opened = ledger.opened();
    for (const other of ledger.cardRows(row.taskId, row.cardKey, row.bbProjectId)) {
      if (other.localId === row.localId) continue;
      if (live(other.tokenDigest)) throw refuse("conflict", "admission_live", `Another admission on the card (${other.phase}) still has a valid token.`);
      if (activePhases.has(other.phase)) throw refuse("conflict", "admission_active", `Another launch on the card is ${other.phase}.`);
      if (other.phase === "reserve_pending") {
        // Null columns cannot prove a call awaiting its reserve is gone. Only a recorded refusal before the reserve call, or a row
        // bound by an earlier process, older than a reserve call can last, is: that process died with the call, and Work Board's
        // own check covers its side.
        const untouched = other.reservationId === null && other.tokenDigest === null && other.dispatchAt === null &&
          other.childId === null && other.marker === null;
        // Definitely unsubmitted: this process's own start was refused by the unresolved gate before it could reserve, or an
        // earlier process bound it and a reserve call has long since ended.
        // A row this activation's gate let through (a start reused it) may have a reserve call pending now, whatever its age.
        const unsubmitted = !ledger.passedGateThisActivation(other.localId) &&
          (ledger.refusedBeforeReserve(other.localId) || (other.rowid <= opened.rowid && Date.now() - opened.at >= reserveMargin));
        if (!untouched || !unsubmitted) {
          throw refuse("conflict", "reserve_in_flight", "Another admission on the card may still be awaiting its reservation.");
        }
      }
    }
    // Spawn Gate's own event of the failed first dispatch. It carries no attempt ID, so it corroborates by project, parent and
    // time after the dispatch marker only; none found stops the pair.
    let spawnError: Evaluated["spawnError"] = null;
    if (pair.staffing) {
      const find = (operation: string, reason: string) => {
        if (row.dispatchAt === null) return notRecordedEvent;
        const events = db.prepare<[string, string, string, string, string, string, string], { timestamp: string }>(`SELECT timestamp FROM gate_refusal_events
          WHERE operation = ? AND reason = ? AND projectId = ? AND parentThreadId = ? AND timestamp >= ? AND timestamp <= ?
            AND (card IS NULL OR card = '' OR card = ?) ORDER BY timestamp, rowid`).all(operation, reason, row.bbProjectId, row.parentThreadId, row.dispatchAt,
          new Date(Date.parse(row.dispatchAt) + spawnErrorWindow).toISOString(), row.cardKey);
        return events.length ? { at: events[0]!.timestamp, matched: events.length } : notRecordedEvent;
      };
      spawnError = { spawnError: find("start", "spawn_error"), dispatchFailure: find("dispatch", "card_policy_unverified") };
    }
    return { row, staffing: pair.staffing ? stagedStaffing(row.attemptId, input.childThreadId) : null, spawnError };
  }

  /**
   * The child must be gone: a direct read says `thread_not_found`, no archived or live listing of that exact ID (hidden
   * included, no parent or project filter that could hide it, no offset to shift) returns it, and a last direct read
   * still says `thread_not_found`. Anything else that cannot be read completely holds.
   */
  async function observeHost(childId: string, signal: AbortSignal) {
    const unavailable = (what: string) => new Pending("read_unavailable", `${what} could not be read completely; nothing was written and the launch stays fenced.`);
    const gone = async (what: string) => {
      try {
        await sdk.threads.get({ threadId: childId, signal });
      } catch (error) {
        if (hostCode(error) === "thread_not_found") return true;
        throw unavailable(what);
      }
      return false;
    };
    if (!(await gone("The child thread"))) throw refuse("conflict", "child_visible", "The host still returns the child thread.");
    const limit = 10;
    for (const archived of [true, false]) {
      let found;
      try {
        found = await sdk.threads.list({ threadIds: [childId], archived, includeHidden: true, limit, signal });
      } catch { throw unavailable(archived ? "The archived listing of the child" : "The live listing of the child"); }
      if (!Array.isArray(found) || found.length >= limit || found.some(entry => typeof entry !== "object" || entry === null || typeof entry.id !== "string")) {
        throw unavailable("The listing of the child");
      }
      if (found.some(entry => entry.id === childId)) {
        throw refuse("conflict", archived ? "child_archived" : "child_visible", "The host lists the child.");
      }
      // Only an empty, well-formed answer proves absence. An unrelated thread contradicts a request for this exact ID: not evidence.
      if (found.length > 0) throw unavailable("The listing of the child, which returned an unrelated thread,");
    }
    if (!(await gone("The child thread after the listing"))) throw refuse("conflict", "child_visible", "The child appeared while it was being read.");
    return { threadGet: "thread_not_found", listedExactId: false, at: now() };
  }

  const factsOf = (input: Input) => Object.fromEntries(factNames.map(name => [name, input.facts[name] ?? notRecorded]));
  const staffingAudit = (current: Evaluated, input: Input) => current.staffing ? JSON.stringify({
        // Keeping an already started receipt is not a recovery: its actual attachment state is kept and audited as it is.
        action: current.staffing.recover ? "recover_started_receipt" : "keep_started_receipt",
        attachment: current.staffing.recover ? "pending" : current.staffing.attachment, previous: current.staffing.previous,
        tupleDigest: current.staffing.tupleDigest, receiptDigest: current.staffing.receiptDigest,
        note: current.staffing.recover
          ? `Receipt recovered by operator close under owner decision ${input.decisionId} (revision ${input.decisionRevision}), actor ${input.operatorThreadId}.`
          : `Existing started receipt for this child kept as it was, not recovered, by operator close under owner decision ${input.decisionId} (revision ${input.decisionRevision}), actor ${input.operatorThreadId}.`,
        limits: "The exact creation time of the child is not recorded: attachedAt is the first sighting. The events below carry no attempt ID: they corroborate by project, parent and time only, and the second is a dispatch failure of the same parent, not proof it was this child. A time nobody recorded is not-recorded. The observed completed turn is kept.",
        threadCreatedAt: notRecorded,
        dispatchFailedAt: current.spawnError && { ...current.spawnError.spawnError, source: current.spawnError.spawnError.at ? "sg-events:spawn-error-corroborating" : "not-recorded" },
        sameParentDispatchFailure: current.spawnError && { ...current.spawnError.dispatchFailure, source: current.spawnError.dispatchFailure.at ? "sg-events:same-parent-dispatch-failure-unmatched" : "not-recorded" },
        dispatchClaimed: current.row.dispatchAt ? { at: current.row.dispatchAt, source: "sg-ledger:dispatch-marker", note: "the original dispatch marker, not thread creation" } : null,
        facts: factsOf(input) }) : null;

  const authorize = db.transaction((input: Input, pair: Pair, before: Evaluated, observed: object) => {
    const existing = ledger.operatorClose(input.attemptId, input.reservationId);
    if (existing) return existing;
    const current = evaluate(input, pair);
    if (JSON.stringify(current.row) !== JSON.stringify(before.row)) throw refuse("conflict", "state_changed", "The launch row changed during the checks.");
    // The tuple and receipt read before the host reads must be the ones validated here, before the approval is spent.
    if (JSON.stringify(current.staffing) !== JSON.stringify(before.staffing)) {
      throw refuse("conflict", "staffing_evidence_changed", "The original Staffing v1 tuple or receipt changed while the host was being read.");
    }
    const at = now();
    ledger.authorizeOperatorClose({
      attemptId: input.attemptId, reservationId: input.reservationId, localId: current.row.localId,
      decisionId: input.decisionId, decisionRevision: input.decisionRevision, optionId: input.optionId, operator: input.operatorThreadId,
      taskId: input.taskId, cardKey: input.taskKey, workBoardProjectId: input.workBoardProjectId, bbProjectId: input.bbProjectId,
      parentThreadId: input.parentThreadId, role: input.role, childId: input.childThreadId,
      facts: JSON.stringify(factsOf(input)), observed: JSON.stringify(observed),
      staffing: staffingAudit(current, input),
      authorizedAt: at, dispatchAt: current.row.dispatchAt!,
    });
    return ledger.operatorClose(input.attemptId, input.reservationId)!;
  });

  const release = db.transaction((record: OperatorCloseRecord, resumedBy?: string) => {
    const current = ledger.operatorClose(record.attemptId, record.reservationId);
    if (current?.state === "closed") return current;
    const row = ledger.byReservation(record.attemptId, record.reservationId);
    if (!current || !row || row.localId !== record.localId || row.phase !== "unknown" || row.childId !== null) {
      throw new Error("The launch row is no longer in the state that was authorized.");
    }
    // The row's immutable binding and dispatch marker must still be the ones pinned in the audit and the approval, whatever Work
    // Board answered meanwhile: nothing is written locally from a finalization that rests on a moved row.
    const pinned = ledger.operatorGrant()?.pairs.find(entry => entry.attemptId === record.attemptId && entry.reservationId === record.reservationId);
    if (!pinned || row.taskId !== record.taskId || row.bbProjectId !== record.bbProjectId || row.cardKey !== record.cardKey ||
        row.parentThreadId !== record.parentThreadId || row.role !== record.role || row.dispatchAt !== record.dispatchAt ||
        row.requestDigest !== pinned.requestDigest) {
      throw new Error("The launch row no longer carries the binding and dispatch marker that were authorized.");
    }
    if (!pinsHold(record)) throw new Error("The staffing evidence changed after the approval was spent.");
    const plan = record.staffing ? stagedStaffing(record.attemptId, record.childId) : null;
    // Audit only, and only now that Work Board's exact released receipt was read back: another verified operator finished it.
    if (resumedBy) ledger.noteOperatorResumed(record.attemptId, record.reservationId, resumedBy, now());
    if (!ledger.releaseOperatorClose({ localId: record.localId, attemptId: record.attemptId, reservationId: record.reservationId, childId: record.childId }, now())) {
      throw new Error("The launch row could not be released.");
    }
    if (plan?.recover) {
      recovered(record.attemptId, record.childId, false);
      if (!recoveredReceiptHolds(record.attemptId, plan.expected)) throw new Error("The staffing receipt does not read as the recovered original.");
    }
    return ledger.operatorClose(record.attemptId, record.reservationId)!;
  });

  const resumeChecked = db.transaction((record: OperatorCloseRecord, input: Input, pair: Pair, before: Evaluated, observed: object) => {
    if (ledger.operatorClose(record.attemptId, record.reservationId)?.state !== "refused") throw refuse("conflict", "state_changed", "The close is no longer in the refused state.");
    const current = evaluate(input, pair);
    if (JSON.stringify(current.row) !== JSON.stringify(before.row)) throw refuse("conflict", "state_changed", "The launch row changed while the host was being read.");
    if (JSON.stringify(current.staffing) !== JSON.stringify(before.staffing)) {
      throw refuse("conflict", "staffing_evidence_changed", "The original Staffing v1 tuple or receipt changed while the host was being read.");
    }
    // The evidence this send rests on is saved in the same transaction as the move back to authorized; the refused send's stays as history.
    if (!ledger.resumeOperatorClose(record.attemptId, record.reservationId, { observed: JSON.stringify(observed), facts: JSON.stringify(factsOf(input)),
      staffing: staffingAudit(current, input), at: now() })) throw refuse("conflict", "state_changed", "The close could not be resumed; another path changed it.");
    // The record as it now stands: its pins, state and evidence are what every later check and the finalization use, not the refused one.
    return ledger.operatorClose(record.attemptId, record.reservationId)!;
  });

  /**
   * Synchronous: the launch is still the unknown, childless row that was authorized, with its approved scope, request digest and dispatch
   * marker, and the original Staffing pins still hold. Another legitimate path may have settled it since the approval was spent; then
   * nothing more is released or settled here and that path's result stands. Run again after every await that precedes a send.
   */
  function assertSendable(record: OperatorCloseRecord, pins = true) {
    const row = ledger.byReservation(record.attemptId, record.reservationId);
    if (!row || row.localId !== record.localId || row.phase !== "unknown" || row.childId !== null) {
      throw refuse("conflict", "state_changed", `The launch row is ${row?.phase ?? "missing"}${row?.childId ? " with a child" : ""} now; another path settled it, so this close releases nothing.`);
    }
    const pinned = ledger.operatorGrant()?.pairs.find(entry => entry.attemptId === record.attemptId && entry.reservationId === record.reservationId);
    if (row.taskId !== record.taskId || row.bbProjectId !== record.bbProjectId || row.cardKey !== record.cardKey ||
        row.parentThreadId !== record.parentThreadId || row.role !== record.role || !pinned || row.requestDigest !== pinned.requestDigest ||
        row.dispatchAt !== record.dispatchAt) {
      throw refuse("conflict", "binding_changed", "The launch row no longer carries the approved scope, request or dispatch marker.");
    }
    let holds = !pins;
    if (pins) try { holds = pinsHold(record); } catch (error) { if (!(error instanceof Held)) throw error; }
    if (!holds) throw refuse("conflict", "staffing_evidence_changed", "The original Staffing v1 tuple or receipt changed after the approval was spent; the launch stays fenced.");
  }

  /** `approved` says the approved Work Board was read after the last host read and nothing but synchronous work has run since. */
  async function finish(record: OperatorCloseRecord, signal: AbortSignal, input: Input, pair: Pair, approved = false): Promise<Output> {
    const resumedBy = input.resumedBy;
    if (record.state !== "closed") {
      // A refused close is a new attempt that reads and pins its own Staffing evidence below; the refused send's pins are history, so only
      // an authorized close (a continuation of the same call) is held to the pins it recorded.
      assertSendable(record, record.state !== "refused");
      // Only one settle call per attempt is ever in flight from here, so an explicit answer can speak for the only call.
      const key = `${record.attemptId}/${record.reservationId}`;
      if (inFlight.has(key)) throw new Pending("settle_pending", "Another call of this close is in flight; replay later. The launch stays fenced.");
      inFlight.add(key);
      try {
        // After an explicit refusal nothing is pending, so the next send is a new close attempt, not a replay: every check is
        // read again, and only if the evidence is still exactly what was read, and the record is still refused, does the guard
        // come back. An ambiguous (authorized) close never comes here: it continues as the same call.
        if (record.state === "refused") {
          // Both Work Board reads come before the first durable write: one before the host reads, one after them, and only the
          // synchronous re-authorization and send bookkeeping run between the last read and the dispatch.
          await requireApprovedWorkBoard(signal);
          const before = evaluate(input, pair);
          const observed = await observeHost(input.childThreadId, signal);
          await requireApprovedWorkBoard(signal);
          record = resumeChecked(record, input, pair, before, observed);
          approved = true;
        }
        // Immediately before the send, so a Work Board rolled back since the approval is spent is never sent the tag. A fresh or
        // re-authorized send read it just before its write and has not yielded since.
        if (!approved) await requireApprovedWorkBoard(signal);
        // Whatever was awaited since the first check (the inventory read, the host reads), the exact launch and its pins are read again with
        // nothing awaited between this and the send bookkeeping.
        assertSendable(record);
        const sent = ledger.sendOperatorClose(record.attemptId, record.reservationId);
        if (sent === undefined) throw refuse("conflict", "state_changed", "The close is no longer waiting for its settle.");
        let settled;
        try {
          settled = await peer.settle({ attemptId: record.attemptId, reservationId: record.reservationId, outcome: "child_stopped", threadId: record.childId, operatorClose: true }, signal);
        } catch {
          // A thrown error, a timeout or an abort says nothing about what Work Board committed: the guard stays.
          throw new Pending("settle_pending", "Work Board has not confirmed the close; replay the same call. The launch stays fenced.");
        }
        // Work Board brands the one answer that speaks for every callback of the attempt: a strictly shaped `held` whose message
        // starts with `close_refused: ` is produced after all earlier callbacks of that attempt finished and none released it,
        // so it proves nothing was released and nothing is pending, whatever came before. Any other `held`, a thrown error, a
        // timeout, an abort or a malformed answer proves nothing: an earlier call may still commit.
        const refusedByChain = heldShape.safeParse(settled);
        // A resumer's call never lifts the guard: it may only finish, and a refusal is for the original operator's attempt to act on.
        if (!resumedBy && refusedByChain.success && refusedByChain.data.message.startsWith(closeRefusedPrefix)) {
          // The moment the exact branded answer arrived is the refusal time, taken before anything is awaited and kept in memory; nothing
          // is persisted from the answer until the inventory read below has succeeded and the guarded refusal applies.
          const refusedAt = now();
          // A Work Board rolled back while the settle was in flight is not trusted to have branded this: the record and the fence stay,
          // and the same call converges later.
          await requireApprovedWorkBoard(signal, "refused");
          if (ledger.refuseOperatorClose(record.attemptId, record.reservationId, sent, refusedAt)) {
            throw new Pending("settle_pending", "Work Board refused the close and released nothing; the ordinary path is open again, or replay the same call.");
          }
        }
        if (settled.status !== "released" || settled.threadId !== record.childId || settled.taskId !== record.taskId ||
            settled.bbProjectId !== record.bbProjectId || settled.workBoardProjectId !== record.workBoardProjectId) {
          throw new Pending("settle_pending", "Work Board has not released the attempt yet; replay the same call. The launch stays fenced.");
        }
        // The local release, the audit and the recovered receipt are response-driven writes: the approved Work Board must still be there.
        await requireApprovedWorkBoard(signal, "released");
      } finally { inFlight.delete(key); }
      try { record = release(record, resumedBy); } catch {
        throw new Pending("local_pending", "Work Board released the attempt but the local record could not be finished; replay the same call.");
      }
    }
    return { status: "closed", attemptId: record.attemptId, reservationId: record.reservationId, childThreadId: record.childId,
      dispatchAt: record.dispatchAt };
  }

  return {
    /** One-time, Work Board only: pins the approval from this plugin's own ledger rows. Never replaces, edits or reads one back. */
    install(input: z.infer<typeof operatorCloseGrantInput>): z.infer<typeof operatorCloseGrantOutput> {
      try {
        // The stored grant decides first. An identical install reads back as present whatever the ledger phases are now,
        // even after some or all of the closes, and writes nothing; any other install against it is refused.
        const stored = ledger.operatorGrant();
        if (stored) {
          const key = (value: { taskKey: string; attemptId: string; reservationId: string; childId: string; workBoardProjectId: string }) =>
            [value.taskKey, value.attemptId, value.reservationId, value.childId, value.workBoardProjectId].join("\u0000");
          const wanted = input.pairs.map(entry => key({ ...entry, childId: entry.childThreadId })).sort();
          const has = stored.pairs.map(key).sort();
          if (stored.decisionId === input.decisionId && stored.decisionRevision === input.decisionRevision && stored.optionId === input.optionId &&
              wanted.length === has.length && wanted.every((value, index) => value === has[index])) {
            return { status: "present", pairs: stored.pairs.length };
          }
          throw refuse("conflict", "grant_exists", "A different approval is already installed; it cannot be replaced or edited.");
        }
        const pairs = input.pairs.map(entry => {
          const row = ledger.byReservation(entry.attemptId, entry.reservationId);
          if (!row || row.cardKey !== entry.taskKey) throw refuse("conflict", "row_missing", "A named attempt has no matching launch row.");
          if (row.phase !== "unknown" || row.childId !== null) throw refuse("conflict", "state_changed", "A named attempt is not an unknown launch without a child.");
          const local = row.localId.startsWith("staffing");
          if (local && row.localId !== `staffing:${row.attemptId}`) throw refuse("conflict", "row_kind", "A named attempt is not a Staffing v1 or ordinary launch.");
          return { attemptId: row.attemptId, reservationId: entry.reservationId, childId: entry.childThreadId, taskKey: row.cardKey, taskId: row.taskId,
            workBoardProjectId: entry.workBoardProjectId, bbProjectId: row.bbProjectId, parentThreadId: row.parentThreadId, role: row.role,
            localId: row.localId, requestDigest: row.requestDigest, staffing: local };
        });
        if (pairs.filter(pair => pair.staffing).length > 1 || new Set(pairs.map(pair => `${pair.attemptId}/${pair.reservationId}`)).size !== pairs.length) {
          throw refuse("conflict", "grant_invalid", "The approval names the same attempt twice or more than one Staffing v1 launch.");
        }
        const result = ledger.installOperatorGrant({ decisionId: input.decisionId, decisionRevision: input.decisionRevision, optionId: input.optionId,
          installedBy: input.operatorThreadId, installedAt: now(), pairs });
        if (result === "different") throw refuse("conflict", "grant_exists", "A different approval is already installed; it cannot be replaced or edited.");
        if (result === "installed") bb.log.info(`Operator close approval installed by ${input.operatorThreadId} for ${pairs.length} attempts`);
        return { status: result, pairs: pairs.length };
      } catch (error) {
        if (error instanceof Held) return { status: "held", message: error.message, retryable: error.retryable };
        throw error;
      }
    },
    async close(input: Input, signal: AbortSignal): Promise<Output> {
      const grant = ledger.operatorGrant();
      const pair = grant && grant.decisionId === input.decisionId && grant.decisionRevision === input.decisionRevision &&
        grant.optionId === input.optionId ? grant.pairs.find(entry => entry.taskKey === input.taskKey && entry.attemptId === input.attemptId &&
          entry.reservationId === input.reservationId && entry.childId === input.childThreadId && entry.taskId === input.taskId &&
          entry.workBoardProjectId === input.workBoardProjectId && entry.bbProjectId === input.bbProjectId &&
          entry.parentThreadId === input.parentThreadId && entry.role === input.role) : undefined;
      if (!pair) throw refuse("forbidden", "pair_not_allowed", "No local approval covers this decision and attempt.");
      // The marker answered is the recorded one: the audit's pinned marker once a decision exists, else the validated ledger row's.
      const result = (status: "verified" | "closed"): Output => ({ status, attemptId: input.attemptId, reservationId: input.reservationId,
        childThreadId: input.childThreadId,
        dispatchAt: ledger.operatorClose(input.attemptId, input.reservationId)?.dispatchAt ?? ledger.byReservation(input.attemptId, input.reservationId)!.dispatchAt! });
      // A spent approval is only continued or read again by the same operator, decision, child and scope.
      const spent = (record: OperatorCloseRecord) => {
        if (!sameRequest(record, input)) throw refuse("conflict", "grant_spent", "This approval was already used by a different request.");
        return record;
      };
      // One validator for every recorded decision, whether it is read back at the start or is the winner of a lost insert race: the exact
      // immutable request and binding, the resumer rule, and the dispatch marker the request names against the pinned one (and, for an
      // unfinished decision, against the current ledger row).
      const checkRecorded = (record: OperatorCloseRecord) => {
        spent(record);
        // A resumer only finishes a decision whose release Work Board already committed. A refused close is a new attempt that
        // only the original operator's checks may start, so a resumer never reauthorizes or sends on it: nothing is read or written.
        if (input.resumedBy && record.state === "refused") {
          throw refuse("conflict", "resume_not_allowed", "A resumer can only finish an already released decision, never a refused or fresh close.");
        }
        // The marker is pinned in the decision: the request, the record and the current ledger row must all agree.
        // A finished close answers its recorded marker; only an unfinished one also needs the ledger row to still carry it.
        const marker = ledger.byReservation(input.attemptId, input.reservationId)?.dispatchAt;
        if ((record.state !== "closed" && (!marker || marker !== record.dispatchAt)) ||
            (input.expectedDispatchAt !== undefined && input.expectedDispatchAt !== record.dispatchAt)) {
          throw refuse("conflict", "binding_changed", "The request names another dispatch marker than the approved launch row.");
        }
      };
      try {
        let approved = false;
        let record = ledger.operatorClose(input.attemptId, input.reservationId);
        if (!record && input.resumedBy) throw refuse("conflict", "resume_without_claim", "There is no recorded decision for this attempt to resume.");
        if (record) checkRecorded(record);
        if (input.phase === "verify") {
          // A finished close answers closed and an ambiguous (authorized) one verified, with no new reads: both continue the same
          // call. A refused one is a new attempt, so every check runs again.
          if (record?.state === "closed") return result("closed");
          await requireApprovedWorkBoard(signal);
          // The decision may have changed while the inventory was awaited: it is read and validated again and the answer follows its current
          // state (a refusal recorded meanwhile needs the fresh checks below; a finished close is answered as closed).
          record = ledger.operatorClose(input.attemptId, input.reservationId);
          if (record) checkRecorded(record);
          if (record?.state === "closed") return result("closed");
          if (record && record.state !== "refused") return result("verified");
          // Read-only and never positive on shifting evidence: the row and the Staffing evidence read before the host reads must be
          // exactly what a second evaluation finds after them, and the answered marker is the validated one.
          const before = evaluate(input, pair);
          await observeHost(input.childThreadId, signal);
          // The decision is read and validated again after the host await, before anything else is evaluated or answered: another
          // operator that claimed meanwhile is refused, and the same operator's decision that moved on answers from its current state.
          record = ledger.operatorClose(input.attemptId, input.reservationId);
          if (record) {
            checkRecorded(record);
            if (record.state === "closed") return result("closed");
            if (record.state !== "refused") return result("verified");
          }
          const after = evaluate(input, pair);
          if (JSON.stringify(after.row) !== JSON.stringify(before.row)) throw refuse("conflict", "state_changed", "The launch row changed while the host was being read.");
          if (JSON.stringify(after.staffing) !== JSON.stringify(before.staffing)) {
            throw refuse("conflict", "staffing_evidence_changed", "The original Staffing v1 tuple or receipt changed while the host was being read.");
          }
          return { status: "verified", attemptId: input.attemptId, reservationId: input.reservationId, childThreadId: input.childThreadId, dispatchAt: after.row.dispatchAt! };
        }
        if (!record) {
          await requireApprovedWorkBoard(signal);
          const before = evaluate(input, pair);
          const observed = await observeHost(input.childThreadId, signal);
          // The second read comes after the host reads and before the first durable write; only synchronous work follows.
          await requireApprovedWorkBoard(signal);
          // A concurrent call may have won the insert: its record is read back and compared like any existing one.
          record = authorize(input, pair, before, observed);
          checkRecorded(record);
          approved = true;
          bb.log.info(`Operator close authorized for ${input.taskKey} by ${input.operatorThreadId} under decision ${input.decisionId}`);
        }
        return await finish(record, signal, input, pair, approved);
      } catch (error) {
        if (error instanceof Held) return { status: "held", message: error.message, retryable: error.retryable };
        throw error;
      }
    },
  };
}
