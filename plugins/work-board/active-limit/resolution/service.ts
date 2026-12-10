import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../../api";
import { publishProjectsChanged, publishTasksChanged } from "../../api";
import type { OperatorCloseInput } from "../../shared/active-gate";
import { getAttempt, type GateAttempt } from "../gate-store";
import { activityOf, hostShowsNoChild, inFlightBlock, sameBinding, standingOf, type Standing } from "./checks";
import { closePairOf, readGrant, type ClosePair, type Grant } from "./grant";
import { ownerDecisionBlock } from "./install";
import { callOperatorClose } from "./peer";
import { authorizedActor, claimKey, releasedByClose, decodeRelease, decodeSnapshot, doneKey, readOne, releaseKey, writeClaim, writeCompletion, writeResume, type CloseSnapshot } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const TOOL_NAME = "work_board_close_approved_attempt";

/** A refusal the caller hears as is; nothing was written. */
export class CloseRefusal extends Error {}

export interface CloseRequest { key: string; attemptId: string; reservationId: string; childThreadId: string }
export interface CloseResult {
  /**
   * The stage the readback actually found. `claimed`: the claim is parked and nothing is settled or released on either side, the approval is not spent. `released`: Work Board's release is
   * committed and the approval is spent, and Spawn Gate's confirmation is pending (a lost answer, say). `closed`: both terminal records agree.
   */
  status: "closed" | "claimed" | "released";
  key: string; attemptId: string; reservationId: string; childThreadId: string;
  decision: { questionId: string; revision: number; optionId: string };
  /** The original claimant, who stays the stored operator on both sides. */
  operator: string;
  /** The current verified operator who carried a close another operator started on, when it is not the claimant. */
  resumedBy?: string;
  message: string;
  /** For `claimed`: the exact reason the close did not finish, as Spawn Gate or Work Board gave it, and whether it can be retried. */
  reason?: { source: "spawn_gate" | "work_board" | "transport"; message: string; retryable: boolean };
  closedAt?: string;
  nextStep?: string;
}

/**
 * The one operation of this slice: the owner-approved, one-time close of one exact attempt as `child_stopped` for its historical child, with no role attached and no `no_start`.
 * Work Board reads everything it can see, asks Spawn Gate to verify its side, then parks one compare-and-set claim (an audit row; the approval is not spent by it) and lets Spawn Gate's own
 * settlement release the attempt, which is what spends the approval. A repeat with the same arguments by the same operator reuses the claim and carries on from whatever was already committed.
 */
export function closeService(bb: BbPluginApi, store: TasksApiStore) {
  const db: Database = bb.storage.database();
  const tell = (task: { id: string; projectId: string }) => { publishTasksChanged(bb, task.id, task.projectId); publishProjectsChanged(bb, task.projectId); };
  const refuse = (message: string) => new CloseRefusal(`${message}; nothing was changed`);

  const sendOf = (grant: Grant, phase: "verify" | "close", operator: string, attempt: GateAttempt, pair: ClosePair, facts: OperatorCloseInput["facts"], meta: { dispatchAt?: string; resumedBy?: string } = {}): OperatorCloseInput => ({
    phase, decisionId: grant.decisionId, decisionRevision: grant.decisionRevision, optionId: grant.optionId, operatorThreadId: operator,
    attemptId: attempt.attemptId, reservationId: attempt.reservationId, childThreadId: pair.childThreadId,
    taskId: attempt.taskId, taskKey: attempt.taskKey, workBoardProjectId: attempt.projectId, bbProjectId: attempt.bbProjectId, parentThreadId: attempt.parentThreadId, role: attempt.role, facts,
    ...(meta.dispatchAt ? { expectedDispatchAt: meta.dispatchAt } : {}), ...(meta.resumedBy ? { resumedBy: meta.resumedBy } : {}),
  });
  /** Released as child_stopped for the grant's child by THIS close (its release marker), never by an ordinary path. */
  const closedAttempt = (attempt: GateAttempt, pair: ClosePair) => attempt.state === "released" && attempt.outcomeCause === "child_stopped" && attempt.threadId === pair.childThreadId && releasedByClose(db, attempt.attemptId);
  const base = (grant: Grant, operator: string, pair: ClosePair) => ({ key: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, decision: { questionId: grant.decisionId, revision: grant.decisionRevision, optionId: grant.optionId }, operator });

  /**
   * From a claim to both terminal records: the claim's facts are read again (the attempt must still be the unknown one without a child, or already released by this very close; any other
   * state means another path settled it and the claim stays unused), then Spawn Gate's close with the original claimant and the pinned dispatch marker, then Work Board's own readback,
   * then the completion row. `resumer` is the current verified operator carrying it on; it is audited and never changes the stored operator.
   */
  async function converge(grant: Grant, claimant: string, resumer: string, attempt: GateAttempt, pair: ClosePair, snapshot: { activity: [string, string, string]; dispatchAt: string }): Promise<CloseResult> {
    const resumedBy = resumer !== claimant ? resumer : undefined;
    const shown = { ...base(grant, claimant, pair), ...(resumedBy ? { resumedBy } : {}) };
    /** What did not finish, at the stage the readback finds now: parked (nothing released, approval unspent) or released (committed, approval spent, Spawn Gate's confirmation pending). */
    const pending = (reason: NonNullable<CloseResult["reason"]>): CloseResult => {
      const now = getAttempt(db, pair.attemptId);
      if (now && closedAttempt(now, pair)) return { ...shown, status: "released", reason,
        message: `${pair.key}: Work Board's release is committed and the approval is spent; Spawn Gate's confirmation is pending: ${reason.message}`,
        nextStep: "New launches of the card stay held until the close completes. Call this tool again with the same arguments, as the current manager, to finish it; nothing new is spent." };
      return { ...shown, status: "claimed", reason,
        message: `${pair.key}: the claim is parked and nothing is settled; ${reason.message}`,
        nextStep: reason.retryable
          ? "The attempt stays held, the owner's approval is not spent and the claim is kept. Call this tool again with the same arguments, as the current manager, to reuse the same claim; no second claim is written. An ordinary resolution of the attempt is not blocked by it."
          : "This is a definite contradiction, not a transient failure: repeating the call will not change it and nothing is settled. The attempt stays held, the owner's approval is not spent and the claim stays parked. Resolve the attempt through its ordinary path; the claim does not block that." };
    };
    const current = getAttempt(db, pair.attemptId);
    if (!current || !(closedAttempt(current, pair) || (current.state === "unknown" && current.threadId === null))) throw refuse(`The attempt is now ${current?.state ?? "missing"} (${current?.outcomeCause ?? "no cause"}${current?.threadId ? `, child ${current.threadId}` : ""}), settled by another path or changed since the claim, so the parked claim is not used`);
    // Before the release the journal is read again, as at every earlier check. Once the release is committed, the journal ids and facts the release transaction verified were stored with
    // its marker, and completion uses that durable snapshot: a journal that moves afterwards cannot change the facts or stop the close from converging.
    let facts: OperatorCloseInput["facts"];
    if (closedAttempt(current, pair)) {
      const marker = readOne(db, releaseKey(pair.attemptId));
      const stored = marker && marker !== "ambiguous" ? decodeRelease(marker.cause) : undefined;
      if (!stored || stored.activity.join() !== snapshot.activity.join()) return pending({ source: "work_board", message: "Work Board's release marker does not carry the verified journal snapshot of this claim", retryable: false });
      facts = stored.facts;
    } else {
      const activity = activityOf(db, current.taskId, pair.childThreadId, snapshot.dispatchAt);
      if (!activity.ok || activity.ids.join() !== snapshot.activity.join()) return pending({ source: "work_board", message: `Work Board's journal for the child no longer matches the claim${activity.ok ? "" : ` (${activity.reason})`}`, retryable: true });
      facts = activity.times;
    }
    const answer = await callOperatorClose(bb, sendOf(grant, "close", claimant, current, pair, facts, { dispatchAt: snapshot.dispatchAt, ...(resumedBy ? { resumedBy } : {}) }));
    if (answer.kind === "unreachable") return pending({ source: "transport", message: answer.message, retryable: true });
    if (answer.kind === "held") return pending({ source: "spawn_gate", message: answer.message, retryable: answer.retryable });
    if (answer.status !== "closed") return pending({ source: "spawn_gate", message: "Spawn Gate did not answer closed", retryable: true });
    if (answer.dispatchAt !== undefined && answer.dispatchAt !== snapshot.dispatchAt) return pending({ source: "spawn_gate", message: "Spawn Gate answered closed with another dispatch marker", retryable: false });
    const after = getAttempt(db, pair.attemptId);
    if (!after || !closedAttempt(after, pair)) return pending({ source: "work_board", message: "Spawn Gate answered closed, but Work Board's record of the attempt is not released", retryable: true });
    const task = store.tasks.getTask(after.taskId);
    const closedAt = store.transaction(() => {
      writeCompletion(db, { projectId: after.projectId, taskId: after.taskId, taskKey: after.taskKey, operator: resumer, attemptId: after.attemptId,
        text: `owner decision ${grant.decisionId}: ${resumer} completed the close of ${after.taskKey} attempt ${after.attemptId} (${after.reservationId}) as child_stopped for ${pair.childThreadId}${resumedBy ? ` started by ${claimant}` : ""}; Work Board's attempt is released, Spawn Gate answered closed and the approval is spent` });
      return readOne(db, doneKey(after.attemptId));
    });
    if (closedAt === undefined || closedAt === "ambiguous") return pending({ source: "work_board", message: "The completion could not be read back", retryable: true });
    if (task) tell(task);
    return { ...shown, status: "closed", message: `${pair.key}: the attempt is released as child_stopped for ${pair.childThreadId}; no role was attached and no no_start was written.`, closedAt: closedAt.at };
  }

  return {
    async close(caller: string | undefined, request: CloseRequest): Promise<CloseResult> {
      const read = readGrant(bb);
      if (!read.ok) throw refuse(`This close is not available: ${read.reason}`);
      const grant = read.grant;
      const pair = closePairOf(grant, request);
      const attempt = pair ? getAttempt(db, pair.attemptId) : undefined;
      const task = attempt ? store.tasks.getTask(attempt.taskId) : undefined;
      const standing: Standing | null = task ? standingOf(db, caller, task) : null;
      // One answer for a foreign caller, a missing card and a row outside the table: nothing about the card or its attempt is revealed.
      if (!caller?.startsWith("thr_") || !pair || !attempt || !task || !standing) throw new CloseRefusal(`Only the current manager of the card's project can close one of the three attempts the owner approved, naming its key, attemptId, reservationId and childThreadId exactly; nothing was read or changed`);
      if (!sameBinding(db, attempt, pair) || task.projectId !== attempt.projectId || task.id !== pair.taskId) throw refuse("Work Board's record of the attempt is not the approved one");

      const claim = readOne(db, claimKey(pair.attemptId));
      const done = readOne(db, doneKey(pair.attemptId));
      if (claim === "ambiguous" || done === "ambiguous") throw refuse("The approval of this attempt is recorded more than once");
      if (done !== undefined) {
        // A finished close answers from its stored rows and the attempt's own record, with no write and no call.
        if (claim === undefined || !closedAttempt(attempt, pair)) throw refuse("The completion of this close does not match the attempt's record");
        return { ...base(grant, claim.actor, pair), status: "closed", message: `${pair.key}: already closed as child_stopped for ${pair.childThreadId} by ${claim.actor}; nothing was written.`, closedAt: done.at };
      }
      if (claim !== undefined) {
        const snapshot = decodeSnapshot(claim.cause);
        if (!snapshot || snapshot.operator !== claim.actor || snapshot.attemptId !== pair.attemptId || snapshot.child !== pair.childThreadId) throw refuse("The recorded approval of this attempt cannot be read");
        if (snapshot.decision !== grant.decisionId || snapshot.revision !== grant.decisionRevision || snapshot.option !== grant.optionId) throw refuse("The claim does not belong to the installed grant's decision");
        // Another current manager may carry the exact same close on only after Work Board's own release is committed (the claimant may have lost the project since): before it the claim stays
        // the claimant's. The stored operator never changes and the resumer is audited.
        if (authorizedActor(db, pair.attemptId, claim.actor) !== caller) {
          if (!closedAttempt(attempt, pair)) throw refuse(`The claim for this attempt is parked by ${claim.actor}; only that manager can carry it on before Work Board's release, and a different manager can only finish it afterwards`);
          const resumed = store.transaction(() => {
            const freshTask = store.tasks.getTask(attempt.taskId);
            const freshAttempt = getAttempt(db, pair.attemptId);
            if (!freshTask || !standingOf(db, caller, freshTask)) throw refuse("You are no longer the project's manager");
            if (!freshAttempt || !closedAttempt(freshAttempt, pair)) throw refuse("The attempt is no longer released by this close");
            return writeResume(db, { projectId: attempt.projectId, taskId: attempt.taskId, taskKey: attempt.taskKey, actor: caller, attemptId: pair.attemptId, claimant: claim.actor });
          });
          if (resumed) tell(task);
        }
        return converge(grant, claim.actor, caller, attempt, pair, snapshot);
      }

      // No claim yet: every read first, and nothing is written until all of them agree.
      const decision = ownerDecisionBlock(db, grant);
      if (decision) throw refuse(`The owner's approval is not usable: ${decision}`);
      if (attempt.state !== "unknown" || attempt.threadId !== null) throw refuse(`The attempt is ${attempt.state}${attempt.threadId ? ` with ${attempt.threadId} bound` : ""}, not an unknown one without a bound child`);
      const blocked = inFlightBlock(db, attempt, pair);
      if (blocked) throw refuse(`Something of this card is in flight or not as approved: ${blocked}`);
      const activity = activityOf(db, attempt.taskId, pair.childThreadId, attempt.createdAt);
      if (!activity.ok) throw refuse(`Work Board's journal does not match: ${activity.reason}`);
      const host = await hostShowsNoChild(bb, attempt, pair.childThreadId);
      if (!host.ok) throw refuse(`The host's answer does not match: ${host.message}`);
      const verified = await callOperatorClose(bb, sendOf(grant, "verify", caller, attempt, pair, activity.times));
      if (verified.kind !== "answered") throw refuse(`Spawn Gate did not verify its side: ${verified.message}`);
      // The original dispatch marker of this exact attempt, as Spawn Gate's own ledger holds it. The reservation's creation is not the dispatch: the child's attach must come strictly after the marker.
      const dispatchAt = verified.dispatchAt;
      if (dispatchAt === undefined || Number.isNaN(Date.parse(dispatchAt))) throw refuse("Spawn Gate did not name the original dispatch marker of this attempt");
      const afterDispatch = activityOf(db, attempt.taskId, pair.childThreadId, dispatchAt);
      if (!afterDispatch.ok || afterDispatch.ids.join() !== activity.ids.join()) throw refuse(`Work Board's journal does not fit the dispatch marker: ${afterDispatch.ok ? "the journal changed" : afterDispatch.reason}`);

      const spent = store.transaction((): "written" | "exists" => {
        const fresh = getAttempt(db, pair.attemptId);
        const freshTask = fresh && store.tasks.getTask(fresh.taskId);
        if (!fresh || !freshTask || fresh.state !== "unknown" || fresh.threadId !== null || fresh.updatedAt !== attempt.updatedAt || freshTask.projectId !== fresh.projectId) throw refuse("The attempt changed while it was checked");
        const again = standingOf(db, caller, freshTask);
        if (!again) throw refuse("You are no longer the project's manager");
        const gone = readOne(db, claimKey(pair.attemptId));
        if (gone === "ambiguous") throw refuse("The approval of this attempt is recorded more than once");
        if (gone !== undefined) {
          if (gone.actor !== caller) throw refuse(`The claim for this attempt is parked by ${gone.actor}; it is resumed by calling again`);
          return "exists";
        }
        const reason = ownerDecisionBlock(db, grant) ?? inFlightBlock(db, fresh, pair);
        if (reason) throw refuse(`The checks changed while they ran: ${reason}`);
        const seen = activityOf(db, fresh.taskId, pair.childThreadId, dispatchAt);
        if (!seen.ok || seen.ids.join() !== activity.ids.join()) throw refuse("The child's journal changed while it was checked");
        const snapshot: CloseSnapshot = { v: 1, decision: grant.decisionId, revision: grant.decisionRevision, option: grant.optionId, operator: caller, standing: again, key: fresh.taskKey, taskId: fresh.taskId,
          attemptId: fresh.attemptId, reservationId: fresh.reservationId, child: pair.childThreadId, row: fresh.updatedAt, dispatchAt, activity: activity.ids };
        writeClaim(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, operator: caller, attemptId: fresh.attemptId, snapshot,
          text: `owner decision ${grant.decisionId} (revision ${grant.decisionRevision}, option ${grant.optionId}) claimed, not yet spent (the release spends it): ${caller} (${again}) closes ${fresh.taskKey} attempt ${fresh.attemptId} (${fresh.reservationId}) as child_stopped for ${pair.childThreadId}, with no role attached and no no_start. Read first: the child's Work Board journal (attach, completed turn, missing detach), the host (thread_not_found, absent from the archived list), nothing else in flight on the card, Spawn Gate's verify. An assumption the owner accepted, not a confirmed deletion` });
        return "written";
      });
      if (spent === "written") tell(task);
      return converge(grant, caller, caller, attempt, pair, { activity: activity.ids, dispatchAt });
    },
  };
}
export type CloseService = ReturnType<typeof closeService>;
