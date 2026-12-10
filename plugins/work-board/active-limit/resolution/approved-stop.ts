import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../../api";
import { publishProjectsChanged, publishTasksChanged } from "../../api";
import { GATE_PLUGIN } from "../../shared/active-gate";
import { getAttempt, isUnresolved, transition, type GateAttempt } from "../gate-store";
import { getLimit, recordAudit } from "../store";
import { activityOf, hostShowsNoChild, inFlightBlock, sameBinding, standingOf } from "./checks";
import { authorizedActor, CLOSE_PATH, claimKey, decodeSnapshot, encodeRelease, readOne, releaseKey, type CloseRow, type CloseSnapshot } from "./store";
import { closePairOfAttempt, readGrant, type Grant } from "./grant";
import { ownerDecisionBlock } from "./install";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** What the settlement does with a `child_stopped` for an attempt that has no bound child. `none`: no claim exists, so the ordinary rules apply unchanged. */
export type ApprovedStop = { kind: "released" } | { kind: "settled" } | { kind: "wait"; message: string } | { kind: "refused"; message: string } | { kind: "unproven"; message: string };

/**
 * The stored truth about whether this close already released the attempt, read now (synchronously, so nothing can commit between the read and the caller's use of it):
 * - `released`: the exact child_stopped of this child, with this operation's release marker and the exact claim it rested on;
 * - `not`: the attempt is still unresolved and no release marker exists, so this close did not release it;
 * - `unproven`: anything else, including a terminal attempt whose marker is absent or unreadable (it may have been released by this close or by another path, and nothing says which),
 *   a marker beside an attempt that is not released, and a claim that does not match.
 * A refusal may be branded as proof of "nothing was released" only from `not`.
 */
export function closeReleaseOf(db: Database, attemptId: string, child: string): "released" | "not" | "unproven" {
  const row = getAttempt(db, attemptId);
  if (!row) return "unproven";
  const marker = readOne(db, releaseKey(attemptId));
  if (marker === "ambiguous") return "unproven";
  if (isUnresolved(row.state)) return marker === undefined ? "not" : "unproven";
  if (marker === undefined || row.state !== "released" || row.outcomeCause !== "child_stopped" || row.threadId !== child) return "unproven";
  const claim = readOne(db, claimKey(attemptId));
  const snapshot = claim && claim !== "ambiguous" ? decodeSnapshot(claim.cause) : null;
  return snapshot && snapshot.attemptId === attemptId && snapshot.child === child && snapshot.reservationId === row.reservationId && snapshot.taskId === row.taskId ? "released" : "unproven";
}

/** The exact claim of an attempt, only when it names exactly this attempt, reservation, card and child, and the operator's grant still lists that pair. */
export function claimOf(db: Database, attempt: GateAttempt, child: string, grant: Grant | null): { row: CloseRow; snapshot: CloseSnapshot } | { problem: string } | null {
  // The ordinary rules never depend on the installed grant: an attempt with no claim of its own is simply not this operation.
  const row = readOne(db, claimKey(attempt.attemptId));
  if (row === undefined) return null;
  if (row === "ambiguous") return { problem: "the approval of this attempt is recorded more than once" };
  const snapshot = decodeSnapshot(row.cause);
  if (!snapshot || row.outcome !== "held" || row.actor !== snapshot.operator) return { problem: "the recorded approval of this attempt cannot be read" };
  if (!grant) return { problem: "the installed grant is no longer usable (it does not read back against this release's pin), so the parked claim is not used" };
  const pair = closePairOfAttempt(grant, attempt.attemptId);
  if (!pair || snapshot.attemptId !== attempt.attemptId || snapshot.reservationId !== attempt.reservationId || snapshot.taskId !== attempt.taskId || snapshot.key !== attempt.taskKey || snapshot.key !== pair.key
    || pair.reservationId !== attempt.reservationId || pair.taskId !== attempt.taskId || pair.workBoardProjectId !== attempt.projectId || pair.bbProjectId !== attempt.bbProjectId
    || pair.parentThreadId !== attempt.parentThreadId || pair.role !== attempt.role || snapshot.child !== pair.childThreadId || snapshot.child !== child
    || snapshot.decision !== grant.decisionId || snapshot.revision !== grant.decisionRevision || snapshot.option !== grant.optionId) return { problem: "the recorded approval does not name this attempt, card, child and the installed grant" };
  return { row, snapshot };
}

/**
 * The settlement half of the owner-approved close: Spawn Gate's `child_stopped` with the exact child for an attempt that still has no bound child, accepted only because this exact
 * pair's claim was written locally (the claim parked, with its operator). Everything the claim rested on is read again here, in the transaction that writes: the operator still
 * holds standing, the attempt row is unchanged, nothing else of the card is in flight, and the child's journal is as it was. The host's two answers are read again just before.
 */
export function approvedStop(bb: BbPluginApi, store: TasksApiStore) {
  const db: Database = bb.storage.database();
  // One settlement of an attempt at a time: a callback starts only after every earlier callback of the same attempt in this process has finished. So an answer that refuses (a held
  // from here) proves that no earlier callback is still pending and that none released the attempt; a callback in flight when the process stops cannot commit after it.
  const chains = new Map<string, Promise<unknown>>();
  const serial = <T>(attemptId: string, run: () => Promise<T>): Promise<T> => {
    const tail = chains.get(attemptId) ?? Promise.resolve();
    const next = tail.then(run, run);
    const mark = next.then(() => undefined, () => undefined);
    chains.set(attemptId, mark);
    void mark.then(() => { if (chains.get(attemptId) === mark) chains.delete(attemptId); });
    return next;
  };
  return (attempt: GateAttempt, child: string): Promise<ApprovedStop> => serial(attempt.attemptId, () => settleOne(attempt, child));
  async function settleOne(queued: GateAttempt, child: string): Promise<ApprovedStop> {
    // The caller read the attempt before it queued; an earlier callback of this attempt may have committed since. The stored row is read again here, first of all, and is the one used
    // from here on: a release already committed by this close is answered as it is, and a row that cannot be read exactly is never answered with a refusal that claims proof.
    const stored = closeReleaseOf(db, queued.attemptId, child);
    if (stored === "released") return { kind: "settled" };
    if (stored === "unproven") return { kind: "unproven", message: "Work Board cannot read the stored state of this attempt exactly, so it cannot say whether the close already released it" };
    const attempt = getAttempt(db, queued.attemptId)!;
    const read = readGrant(bb);
    const claim = claimOf(db, attempt, child, read.ok ? read.grant : null);
    if (claim === null) return { kind: "unproven", message: "The attempt has no parked claim of an owner-approved close, so this tagged settlement proves nothing" };
    if ("problem" in claim) return { kind: "refused", message: `${claim.problem}; nothing was changed` };
    const { snapshot } = claim;
    const host = await hostShowsNoChild(bb, attempt, child);
    if (!host.ok) return { kind: "wait", message: `${host.message}; the slot stays held and the claim stays parked; the approval is not spent` };
    const refuse = (message: string): ApprovedStop => ({ kind: "refused", message: `${message} Nothing was changed.` });
    const hold = (message: string): ApprovedStop => ({ kind: "wait", message: `${message} The slot stays held and the claim stays parked; the approval is not spent.` });
    const result = store.transaction((): ApprovedStop => {
      const fresh = getAttempt(db, attempt.attemptId);
      // A concurrent identical settlement may have released it between the read and now: the same release is the same answer, written once.
      if (closeReleaseOf(db, attempt.attemptId, child) === "released") return { kind: "settled" };
      if (!fresh || fresh.state !== "unknown" || fresh.threadId !== null) return refuse("The attempt is no longer unknown without a bound child.");
      if (fresh.updatedAt !== snapshot.row) return refuse("The attempt changed after it was approved.");
      const task = store.tasks.getTask(fresh.taskId);
      if (!task || task.projectId !== fresh.projectId) return hold("The card is no longer in the tracker the attempt was admitted in.");
      const actor = authorizedActor(db, fresh.attemptId, snapshot.operator);
      if (!standingOf(db, actor, task)) return hold(`${actor} is no longer the project's manager; once Work Board's release is committed the new current manager can finish the same close by calling the tool again, before it the claim stays parked.`);
      const pair = closePairOfAttempt(read.ok ? read.grant : ({ pairs: [] } as unknown as Grant), fresh.attemptId);
      if (!pair) return hold("The installed grant no longer lists this attempt.");
      if (!sameBinding(db, fresh, pair)) return refuse("The attempt no longer matches the binding the grant stored.");
      // The owner's answer is read again from its stored record in this very transaction, as at install: the same question, revision and option, the owner app's own answer, no withdrawal and
      // no later revision. The installed grant itself does not change (it stays as registered); only this release is refused, the claim stays parked and the approval unspent.
      const answer = ownerDecisionBlock(db, { decisionId: snapshot.decision, decisionRevision: snapshot.revision, optionId: snapshot.option });
      if (answer) return refuse(`The owner's recorded decision no longer stands: ${answer}.`);
      const blocked = inFlightBlock(db, fresh, pair, "settling");
      if (blocked) return hold(`Something of this card is in flight: ${blocked}.`);
      const activity = activityOf(db, fresh.taskId, child, snapshot.dispatchAt);
      if (!activity.ok) return hold(`${activity.reason}.`);
      if (activity.ids.join() !== snapshot.activity.join()) return hold("The child's journal changed after it was approved.");
      if (!transition(db, fresh.attemptId, ["unknown"], "released", { outcomeCause: "child_stopped", threadId: child, expectThread: null })) return refuse("The attempt changed while it was closed.");
      // The marker of this release, in the same transaction: it tells it apart from an ordinary child_stopped of the same child.
      db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(fresh.projectId, fresh.taskId, fresh.taskKey, new Date().toISOString(), CLOSE_PATH, actor, "reservation_released", null, null, encodeRelease(`owner decision ${snapshot.decision}: ${actor} (standing now) released ${fresh.taskKey} attempt ${fresh.attemptId} through the owner-approved close, claimed by ${snapshot.operator}`, { v: 1, activity: activity.ids as [string, string, string], facts: activity.times }), releaseKey(fresh.attemptId));
      recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: "spawn gate", actor: GATE_PLUGIN, outcome: "reservation_released", occupancy: null, limit: getLimit(db, fresh.projectId).limit,
        cause: `owner decision ${snapshot.decision} (revision ${snapshot.revision}, option ${snapshot.option}): ${snapshot.operator} (${snapshot.standing}) closed ${fresh.taskKey} attempt ${fresh.attemptId} (${fresh.reservationId}) as child_stopped for ${child}; the host answered thread_not_found and the archived list lacks it, an assumption the owner accepted, not a confirmed deletion` });
      return { kind: "released" };
    });
    if (result.kind === "released") { publishTasksChanged(bb, attempt.taskId, attempt.projectId); publishProjectsChanged(bb, attempt.projectId); }
    return result;
  }
}
