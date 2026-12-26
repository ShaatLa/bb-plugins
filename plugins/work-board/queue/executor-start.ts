import { randomUUID } from "node:crypto";
import { ProjectLimitRefusal, admit, queueAdmission, readFactsIfLimited } from "../active-limit/admission";
import { readWorkFacts, type WorkFacts } from "../active-limit/occupancy";
import { activityService } from "../activity";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { delegateToExistingThread, recordExistingDispatch } from "../delegate";
import { cardComment, SURFACE_AFTER_MS } from "../notices/once";
import { activeStart, cardFacts, resolveCommand, unfinishedPredecessors } from "../schedule/store";
import type { QueueStartInfo } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { isDefiniteSendFailure, searchAttentionMarker } from "../steer";
import { heldQueueStart, inFlightQueueStart, queueStartMarker, unsettledQueueDelivery, unsettledText, type QueueStartRow } from "./queue-starts";
import { autoDispatchEnabled } from "./auto-settings";
import { PARKED_WAIT_TEXT, cardWait, parkedLead, readLeadRest, type LeadRest } from "./parked-lead";
import { wakeReturnPass, wakeReturns } from "./auto-dispatch";
import { unreadClears } from "../pause/returners";
import { getLimit } from "../active-limit/store";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { verifyDelivery, closeHold, bindHold } from "./delivery-hold";
import { currentStay, laneFront, managerOf, queuePhase, rowOf, START_QUEUE, statusRevision, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// The manual start of a card queued for a lead, when it is that lead's first card: the card is sent to that session through the existing-thread path. It is claimed before the send,
// so one card is sent once per stay and never twice while a send is in flight or unconfirmed; an uncertain send is never repeated without a person.

const launchOf = (row: QueueStartRow) => ({ stay: row.stay, revision: row.status_revision });
const infoOf = (row: QueueStartRow): QueueStartInfo => ({ id: row.id, taskId: row.task_id, threadId: row.thread_id, state: row.state, ...(row.error ? { error: row.error } : {}) });
const getRow = (db: Database, id: string) => db.prepare<[string], QueueStartRow>("SELECT * FROM queue_starts WHERE id=?").get(id)!;
const resolveHint = (key: string) => `check that session, then run bb work-board start ${key} --resolve sent|not-sent`;

/** The lead and stay the start was chosen for, captured before anything was awaited: a card removed and added again is another stay, and is never started on the old choice. */
export interface StartExpectation { threadId: string; stay: string | null }

/** Thrown inside the automatic claim when the queue or the proof the dispatcher selected on changed: nothing was claimed or sent, and the dispatcher scans again. */
export class AutoSelectionChanged extends Error {
  /** `stop`: the pass could not read what it needed (not a definite change), so it stops instead of scanning again. */
  constructor(message: string, readonly stop = false) { super(message); }
}
/**
 * The internal context only the dispatcher passes. `revalidate` reads the host-backed reasons for skipping every higher-ranked card again; the send calls it after every await it makes to prepare the claim,
 * with only the claim after it. `recheck` runs in the claim's transaction, and the switch is read again right before the send.
 */
export interface AutoStart { recheck(): string | null; revalidate(): Promise<{ reason: string; stop: boolean } | null> }

export const UNREAD_CLEARS = "a cleared background signal has to be read again before a new start";

/** The claim, in one transaction: the refusals are read again and the row is inserted `sending`; the indexes make a second claim fail whoever it comes from. */
function claim(db: Database, input: { taskId: string; actor: string; expect?: StartExpectation | undefined; auto?: AutoStart | undefined; overLimit?: boolean | undefined }, limited: { facts?: WorkFacts; verified?: boolean } = {}): QueueStartRow {
  return db.transaction(() => {
    const card = cardFacts(db, input.taskId);
    if (!card) throw new Error("Task not found");
    if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be started`);
    const place = rowOf(db, card.id);
    if (!place || place.thread_id === START_QUEUE) throw new Error(`${card.key} is not queued for a lead`);
    if (input.expect && (place.thread_id !== input.expect.threadId || (currentStay(db, card.id)?.stay ?? null) !== input.expect.stay)) {
      if (input.auto) throw new AutoSelectionChanged(`${card.key} changed in the queue while the start was prepared`);
      throw new Error(`${card.key} changed in the queue while the start was prepared; nothing was sent, try again`);
    }
    const front = laneFront(db, card.projectId, place.thread_id)!;
    if (front.task_id !== card.id) throw new Error(`${card.key} is queued behind ${cardFacts(db, front.task_id)?.key ?? front.task_id} for ${place.thread_id}; bring it to the front of that lead's cards first (bb work-board queue move ${card.key} --position ${front.position})`);
    const status = db.prepare<[string], { status: string }>("SELECT status FROM tasks WHERE id=?").get(card.id)!.status;
    if (queuePhase(zoneOf(db, card.projectId), status) !== "pre") throw new Error(`${card.key} is already in ${status}; there is nothing to start`);
    const blockers = unfinishedPredecessors(db, card.id);
    if (blockers.length) throw new Error(`${card.key} is blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}; only Done predecessors let it start`);
    const scheduled = activeStart(db, card.id);
    if (scheduled) throw new Error(scheduled.state === "unknown" ? `${card.key} has a start whose outcome is unknown; resolve it first (${resolveCommand(card.key)})` : `a start for ${card.key} is already in progress`);
    // In flight, unconfirmed, or sent with its hold still open: the one lookup every claim shares, whatever the card's stay or destination was.
    const live = unsettledQueueDelivery(db, card.id);
    if (live) throw new Error(live.state === "sent" ? unsettledText(live, card.key) : live.state === "unknown" ? `a start for ${card.key} to ${live.thread_id} has an unknown outcome: ${resolveHint(card.key)}` : `a start for ${card.key} is already in progress or was sent`);
    // The dispatcher's selection is read again here, against the queue as it is now: any change in the rows, stays, busy-lead evidence or cap discards it.
    const stopped = input.auto?.recheck();
    if (stopped) throw new AutoSelectionChanged(stopped);
    // The claimed row is the card's hold: a card that needs a new project slot is refused here, before the row exists.
    // An automatic start never takes the slot a paused card is coming back into.
    let queue: Parameters<typeof admit>[1]["queue"];
    if (input.auto) {
      if (getLimit(db, card.projectId).limit !== null && unreadClears(db, card.projectId)) throw new AutoSelectionChanged(UNREAD_CLEARS, true);
      const admission = queueAdmission(db, card.id, limited.facts, limited.verified);
      if (admission.kind === "started_cap") throw new AutoSelectionChanged("the project's started-card cap is reached");
      if (admission.kind === "full" && admission.returning.length) throw new ProjectLimitRefusal(card.key, admission.occupancy.count, admission.limit);
      queue = admission.queue;
    }
    admit(db, { taskId: card.id, path: "queue start", actor: input.actor, ...limited, queue, overLimit: input.overLimit });
    const stay = currentStay(db, card.id)!.stay;
    const id = randomUUID(), at = new Date().toISOString();
    try {
      db.prepare<(string | number | null)[]>("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at,origin,hold,status_revision) VALUES (?,?,?,?,?,'sending',?,?,?,?,?,?,'open',?)")
        .run(id, card.id, card.projectId, stay, place.thread_id, queueStartMarker(id), input.actor, at, at, at, input.auto ? "auto" : null, statusRevision(db, card.id));
    } catch (error) {
      if (/UNIQUE/.test(String(error))) throw new Error(`a start for ${card.key} is already in progress or was sent`);
      throw error;
    }
    return getRow(db, id);
  })();
}

/** Ends a row that is still waiting for its outcome; false when something else already did. */
const finish = (db: Database, id: string, from: readonly string[], state: "sent" | "failed" | "unknown", error: string | null, queuedMessageId?: string) =>
  // A definite failure sent nothing, so its hold ends with it; an accepted or unknown send keeps the hold open until the exact input is proven terminal.
  db.prepare<(string | null)[]>(`UPDATE queue_starts SET state=?, error=?, updated_at=?, queued_message_id=COALESCE(?, queued_message_id), hold=CASE WHEN ?='failed' AND hold IS NOT NULL THEN 'closed' ELSE hold END WHERE id=? AND state IN (${from.map((value) => `'${value}'`).join(",")})`).run(state, error, new Date().toISOString(), queuedMessageId ?? null, state, id).changes > 0;

/** Sends the card to the lead it is queued for, when it is that lead's first card. `failed` is a definite failure (a new start may try again); `unknown` is never resent by itself. */
export async function startQueuedCard(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; actor: string; expect?: StartExpectation | undefined; auto?: AutoStart | undefined; overLimit?: boolean | undefined }): Promise<QueueStartInfo> {
  const db = bb.storage.database();
  const place = rowOf(db, input.taskId);
  // The destination and stay chosen now travel with the start to the claim, so a removal and a new add during the awaits below cannot redirect it.
  const expect = input.expect ?? (place && place.thread_id !== START_QUEUE ? { threadId: place.thread_id, stay: currentStay(db, input.taskId)?.stay ?? null } : undefined);
  if (place && place.thread_id !== START_QUEUE) {
    // A session that is gone is refused before anything is claimed, with the delegation path's own message.
    const thread = await bb.sdk.threads.get({ threadId: place.thread_id }).catch((error: unknown) => { throw new Error(`The executor ${place.thread_id} cannot be read (${errorMessage(error)}); nothing was sent`); });
    if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") throw new Error(`The executor ${place.thread_id} is archived, deleted or stopping; nothing was sent. Queue the card for a live session first`);
  }
  const facts = await readFactsIfLimited(bb, store, cardFacts(db, input.taskId)?.projectId ?? "");
  // The last host reads before the claim (the claim itself reads only Work Board's own records, with nothing awaited between).
  const stale = input.auto ? await input.auto.revalidate() : null;
  if (stale) throw new AutoSelectionChanged(stale.reason, stale.stop);
  const row = claim(db, { ...input, expect }, facts);
  // Marked with nothing awaited since the claim: only an automatic send of a parked card is judged again for a working session.
  const parked = Boolean(input.auto) && parkedLead(db, row.task_id) === row.thread_id;
  let read: { facts: WorkFacts; rest: LeadRest } | undefined;
  const parkedCheck = {
    // The host is read afresh: a turn whose event has not arrived is in no shared read begun before this point.
    prepareSend: async () => {
      activityService(bb, store).forget(store.tasks.listTaskThreadsForTasks([row.task_id]).map((link) => link.threadId));
      const [host, rest] = await Promise.all([readWorkFacts(bb, store, row.project_id), readLeadRest(bb, row.task_id, row.thread_id)]);
      read = { facts: host.facts, rest };
    },
  };
  const assertStillParked = () => {
    if (parkedLead(db, row.task_id) !== row.thread_id) throw new Error(`the card is no longer in Backlog in the queue of its current lead ${row.thread_id}`);
    const wait = !read ? "unverified" : read.rest.wait ?? cardWait(read.facts, row.task_id) ?? (read.rest.valid() ? null : "unverified");
    if (wait) throw new Error(PARKED_WAIT_TEXT[wait]);
  };
  publishTasksChanged(bb, row.task_id, row.project_id);
  const progress = { stage: "before" as "before" | "sending" | "sent" };
  try {
    await delegateToExistingThread(bb, store, { taskId: row.task_id, threadId: row.thread_id, extraInstructions: row.marker }, {
      queueStartId: row.id,
      ...(parked ? parkedCheck : {}),
      // The last point before the transport, with nothing awaited between this check and the send: the claimed destination and stay must still stand.
      beforeSend: () => {
        if (!stillCurrent(db, row)) throw new Error(STALE_BEFORE_SEND(row.thread_id));
        // An automatic start the owner switched off before anything was written is definitely unsent; after an accepted write the ordinary confirmation stands whatever the switch says.
        if (row.origin === "auto" && !autoDispatchEnabled(db, row.project_id)) throw new Error(`automatic start was switched off before ${row.thread_id} was sent the card`);
        if (parked) assertStillParked();
        progress.stage = "sending";
      },
      // The host's acknowledgment is written the moment it arrives, before and apart from the link and status write: if that write fails, the receipt (and the open hold) stay and the send is never called unsent.
      afterSend: (delivery) => {
        progress.stage = "sent";
        db.prepare<(string | null)[]>("UPDATE queue_starts SET acked_at=?, queued_message_id=COALESCE(?, queued_message_id) WHERE id=? AND state='sending'").run(new Date().toISOString(), delivery?.queuedMessage?.id ?? null, row.id);
      },
      // The row is marked and the card moves in one transaction: neither can happen without the other.
      inTransaction: (delivery) => { if (!finish(db, row.id, ["sending"], "sent", null, delivery?.queuedMessage?.id)) throw new Error("the start is no longer waiting for its outcome"); },
      mayMove: () => stillCurrent(db, row),
      onStale: () => cardComment(db, row.task_id, STALE(row.thread_id), new Date().toISOString()),
      launch: launchOf(row),
    });
  } catch (error) {
    const message = errorMessage(error);
    if (getRow(db, row.id).state === "sent") bb.log.warn(`Start of ${row.task_id} to ${row.thread_id} was delivered; what followed failed: ${message}`);
    else {
      // Before the send nothing left; a rejection by the server is definite; anything else may have been delivered.
      const { stage } = progress, definite = stage === "before" || (stage === "sending" && isDefiniteSendFailure(error));
      const finished = finish(db, row.id, ["sending"], definite ? "failed" : "unknown", definite ? message : `${message}${stage === "sent" ? " (after the send)" : ""}`);
      publishTasksChanged(bb, row.task_id, row.project_id);
      // Nothing was sent, so the slot is free again. Only the return pass runs: a queue pass now would try the same failing send at once.
      if (finished && definite) wakeReturnPass(bb, store, row.project_id);
      const key = cardFacts(db, row.task_id)?.key ?? row.task_id;
      throw new Error(definite ? `${key} was not started: ${message}. Nothing was sent; start it again when ready.` : `${key}: the start to ${row.thread_id} has an unknown outcome (${message}). It is not sent again by itself: ${resolveHint(key)}`);
    }
  }
  publishCommentsChanged(bb, row.task_id);
  return infoOf(getRow(db, row.id));
}

/**
 * The start still belongs to the card as it is now, read inside the bookkeeping transaction: the same project, still queued for the same
 * lead in the same stay and still that lead's first card, not closed or archived and not started. A project-wide rank change alone is a reorder and changes nothing here.
 * Anything else is a card that moved on while the send was in flight or unknown.
 */
function stillCurrent(db: Database, row: QueueStartRow): boolean {
  const task = db.prepare<[string], { project_id: string; status: string; archived_at: string | null }>("SELECT project_id, status, archived_at FROM tasks WHERE id=?").get(row.task_id);
  if (!task || task.archived_at || task.project_id !== row.project_id || queuePhase(zoneOf(db, task.project_id), task.status) !== "pre") return false;
  const place = rowOf(db, row.task_id);
  return place?.thread_id === row.thread_id && laneFront(db, task.project_id, row.thread_id)?.task_id === row.task_id && currentStay(db, row.task_id)?.stay === row.stay;
}
const STALE_BEFORE_SEND = (thread: string) => `the card changed in the queue (moved, requeued, started or closed) before it was sent to ${thread}`;
const STALE = (thread: string) => `The start to ${thread} was sent, but the card changed meanwhile (moved, requeued, started or closed), so it was not moved; check that session.`;
const LATE = (thread: string) => `The earlier start to ${thread} was confirmed late; check that session.`;

/**
 * An unknown start is confirmed as sent, by its marker or by hand. The row, the link and the move to In Progress share one transaction. After the card
 * changed (closed, archived, moved, started, or queued elsewhere) only the row is recorded and a comment says so; the card is never moved.
 */
async function confirmSent(bb: BbPluginApi, store: TasksApiStore, db: Database, row: QueueStartRow): Promise<void> {
  const task = store.tasks.getTask(row.task_id);
  if (!task) return;
  const thread = await bb.sdk.threads.get({ threadId: row.thread_id }).catch(() => null);
  const mark = () => { if (!finish(db, row.id, ["unknown", "sending"], "sent", null)) throw new Error("the start is no longer waiting for its outcome"); };
  if (thread && thread.archivedAt == null && thread.deletedAt == null) await recordExistingDispatch(bb, store, task, thread, { noticeSkippedMove: false, inTransaction: mark, mayMove: () => stillCurrent(db, row), onStale: () => cardComment(db, row.task_id, LATE(row.thread_id), new Date().toISOString()), launch: launchOf(row) });
  else db.transaction(() => { mark(); cardComment(db, row.task_id, LATE(row.thread_id), new Date().toISOString()); })();
  publishTasksChanged(bb, row.task_id, task.projectId);
  publishCommentsChanged(bb, row.task_id);
}

/**
 * Rechecks the exact input of a sent start whose hold is open and closes the hold when the host shows it terminal. It sends nothing, links nothing and moves nothing.
 * Returns whether the hold closed; `reason` says what is still outstanding when it did not.
 */
async function settleHold(bb: BbPluginApi, db: Database, row: QueueStartRow): Promise<{ closed: boolean; reason?: string }> {
  const proof = await verifyDelivery(bb, row);
  if (proof.kind === "pending") { bindHold(db, row, proof); return { closed: false, reason: proof.reason }; }
  return { closed: closeHold(db, row, proof, () => lifecycleRevision(bb, row.thread_id)) };
}

/** The person's answer to an unknown start to a session: it arrived (`sent`), or it did not (`not-sent`, which allows a new start). For a start already known to be sent, `sent` rechecks the hold. */
export async function resolveQueueStart(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; outcome: "sent" | "not-sent"; actor: string }): Promise<QueueStartInfo> {
  const db = bb.storage.database();
  const card = cardFacts(db, input.taskId);
  if (!card) throw new Error("Task not found");
  const row = inFlightQueueStart(db, input.taskId) ?? heldQueueStart(db, input.taskId);
  if (!row) throw new Error(`${card.key} has no start to a session that is waiting for an answer`);
  if (row.state === "sending") throw new Error(`The start of ${card.key} to ${row.thread_id} is still being sent; wait for its outcome`);
  if (!(input.actor === "owner" || input.actor === row.actor || input.actor === managerOf(db, row.project_id))) throw new Error(`Only the one who started it (${row.actor}), the project's manager or the owner can resolve this start`);
  // A dispatch the host acknowledged is never declared not sent, whatever local write failed afterwards.
  if (input.outcome === "not-sent" && row.acked_at) throw new Error(`The start of ${card.key} to ${row.thread_id} was acknowledged by the host, so it cannot be marked as not sent; check that session, then run bb work-board start ${card.key} --resolve sent`);
  if (row.state === "sent") {
    // A known accepted send cannot be declared not sent, and the hold is cleared only by the host's proof about the exact input.
    if (input.outcome === "not-sent") throw new Error(`The start of ${card.key} to ${row.thread_id} was accepted, so it cannot be marked as not sent; once its input finishes, run bb work-board start ${card.key} --resolve sent`);
    const result = await settleHold(bb, db, row);
    if (!result.closed) throw new Error(`The start of ${card.key} to ${row.thread_id} is not confirmed finished: ${result.reason ?? "the delivery changed while it was checked"}. The hold stays; nothing was resent`);
    publishTasksChanged(bb, row.task_id, row.project_id);
    wakeReturns(bb, store, row.project_id);
    return infoOf(getRow(db, row.id));
  }
  if (input.outcome === "sent") await confirmSent(bb, store, db, row);
  else {
    db.transaction(() => {
      if (!finish(db, row.id, ["unknown"], "failed", `marked as not sent by ${input.actor}`)) throw new Error("the start is no longer waiting for an answer");
      cardComment(db, row.task_id, `The start to ${row.thread_id} was marked as not sent by ${input.actor}; a new start is allowed.`, new Date().toISOString());
    })();
    publishCommentsChanged(bb, row.task_id);
    wakeReturns(bb, store, row.project_id);
  }
  publishTasksChanged(bb, row.task_id, row.project_id);
  return infoOf(getRow(db, row.id));
}

const isConfirmed = (outcome: string) => outcome === "appended" || outcome === "queued" || outcome === "inline";
const chains = new WeakMap<BbPluginApi, Promise<unknown>>();

/** Looks for the marker of every unknown start in its session: one found proves it was sent; none after an hour is written on the card, once. One pass at a time. */
export function sweepQueueStarts(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    // A sent start keeps its hold until the exact input is proven terminal; the same verifier as the operator's recheck decides, and a closed hold frees the slot at once.
    // Fair batching: a pass reads the 50 holds looked at longest ago (never-checked first), across every project, and stamps each one it visits, so older long-running or unreadable deliveries cannot keep a newer one from ever being checked.
    for (const row of db.prepare<[], QueueStartRow>("SELECT * FROM queue_starts WHERE state='sent' AND hold='open' ORDER BY COALESCE(checked_at, ''), created_at, rowid LIMIT 50").all()) {
      db.prepare<[string, string]>("UPDATE queue_starts SET checked_at=? WHERE id=?").run(new Date().toISOString(), row.id);
      try { if ((await settleHold(bb, db, row)).closed) { publishTasksChanged(bb, row.task_id, row.project_id); wakeReturns(bb, store, row.project_id); } } catch (error) { bb.log.warn(`Delivery of ${row.id} could not be checked: ${errorMessage(error)}`); }
    }
    for (const row of db.prepare<[], QueueStartRow>("SELECT * FROM queue_starts WHERE state='unknown' ORDER BY created_at").all()) {
      try {
        // shortcut: a pass reads one bounded stretch of the session's history from the attempt on; a very long history is not searched further, the person resolves it.
        const { receipt } = await searchAttentionMarker(bb, row.thread_id, row.marker, row.attempted_at);
        if (receipt && isConfirmed(receipt.outcome)) { await confirmSent(bb, store, db, row); continue; }
      } catch (error) { bb.log.warn(`Start ${row.id} could not be searched for: ${errorMessage(error)}`); continue; }
      if (!row.surfaced && Date.now() - Date.parse(row.attempted_at) >= SURFACE_AFTER_MS) {
        const key = cardFacts(db, row.task_id)?.key ?? row.task_id;
        db.transaction(() => {
          db.prepare<[string]>("UPDATE queue_starts SET surfaced=1 WHERE id=?").run(row.id);
          cardComment(db, row.task_id, `The start of ${key} to ${row.thread_id} could not be confirmed an hour after it was sent, and it is not sent again by itself. ${resolveHint(key)}.`, new Date().toISOString());
        })();
        publishCommentsChanged(bb, row.task_id);
      }
    }
  }).catch((error: unknown) => bb.log.warn(`Queue start sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
