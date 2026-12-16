import { randomUUID } from "node:crypto";
import { admit, readFactsIfLimited } from "../active-limit/admission";
import type { WorkFacts } from "../active-limit/occupancy";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { delegateToExistingThread, recordExistingDispatch } from "../delegate";
import { assertRecapGateOpen } from "../plans/recap-gate";
import { cardComment, SURFACE_AFTER_MS } from "../notices/once";
import { activeStart, cardFacts, unfinishedPredecessors } from "../schedule/store";
import type { QueueStartInfo } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { isDefiniteSendFailure, searchAttentionMarker } from "../steer";
import { inFlightQueueStart, queueStartMarker, type QueueStartRow } from "./queue-starts";
import { currentStay, laneFront, managerOf, queuePhase, rowOf, START_QUEUE, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// The manual start of a card queued for a lead, when it is that lead's first card: the card is sent to that session through the existing-thread path. It is claimed before the send,
// so one card is sent once per stay and never twice while a send is in flight or unconfirmed; an uncertain send is never repeated without a person.

const infoOf = (row: QueueStartRow): QueueStartInfo => ({ id: row.id, taskId: row.task_id, threadId: row.thread_id, state: row.state, ...(row.error ? { error: row.error } : {}) });
const getRow = (db: Database, id: string) => db.prepare<[string], QueueStartRow>("SELECT * FROM queue_starts WHERE id=?").get(id)!;
const resolveHint = (key: string) => `check that session, then run bb work-board start ${key} --resolve sent|not-sent`;

/** The lead and stay the start was chosen for, captured before anything was awaited: a card removed and added again is another stay, and is never started on the old choice. */
export interface StartExpectation { threadId: string; stay: string | null }

/** The claim, in one transaction: the refusals are read again and the row is inserted `sending`; the indexes make a second claim fail whoever it comes from. */
function claim(db: Database, tasks: TasksApiStore["tasks"], input: { taskId: string; actor: string; expect?: StartExpectation | undefined }, limited: { facts?: WorkFacts; verified?: boolean } = {}): QueueStartRow {
  return db.transaction(() => {
    const card = cardFacts(db, input.taskId);
    if (!card) throw new Error("Task not found");
    if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be started`);
    // Nothing is claimed for a card the owner's Recap approval still holds back: no row, no attempt.
    assertRecapGateOpen(db, tasks, card.id);
    const place = rowOf(db, card.id);
    if (!place || place.thread_id === START_QUEUE) throw new Error(`${card.key} is not queued for a lead`);
    if (input.expect && (place.thread_id !== input.expect.threadId || (currentStay(db, card.id)?.stay ?? null) !== input.expect.stay)) throw new Error(`${card.key} changed in the queue while the start was prepared; nothing was sent, try again`);
    const front = laneFront(db, card.projectId, place.thread_id)!;
    if (front.task_id !== card.id) throw new Error(`${card.key} is queued behind ${cardFacts(db, front.task_id)?.key ?? front.task_id} for ${place.thread_id}; bring it to the front of that lead's cards first (bb work-board queue move ${card.key} --position ${front.position})`);
    const status = db.prepare<[string], { status: string }>("SELECT status FROM tasks WHERE id=?").get(card.id)!.status;
    if (queuePhase(zoneOf(db, card.projectId), status) !== "pre") throw new Error(`${card.key} is already in ${status}; there is nothing to start`);
    const blockers = unfinishedPredecessors(db, card.id);
    if (blockers.length) throw new Error(`${card.key} is blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}; only Done predecessors let it start`);
    const scheduled = activeStart(db, card.id);
    if (scheduled) throw new Error(`${card.key} has a scheduled start (${scheduled.state}); cancel it first (bb work-board schedule cancel ${card.key}) or wait for it`);
    const live = inFlightQueueStart(db, card.id);
    if (live) throw new Error(live.state === "unknown" ? `a start for ${card.key} to ${live.thread_id} has an unknown outcome: ${resolveHint(card.key)}` : `a start for ${card.key} is already in progress or was sent`);
    // The claimed row is the card's hold: a card that needs a new project slot is refused here, before the row exists.
    admit(db, { taskId: card.id, path: "queue start", actor: input.actor, ...limited });
    const stay = currentStay(db, card.id)!.stay;
    const id = randomUUID(), at = new Date().toISOString();
    try {
      db.prepare<string[]>("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at) VALUES (?,?,?,?,?,'sending',?,?,?,?,?)")
        .run(id, card.id, card.projectId, stay, place.thread_id, queueStartMarker(id), input.actor, at, at, at);
    } catch (error) {
      if (/UNIQUE/.test(String(error))) throw new Error(`a start for ${card.key} is already in progress or was sent`);
      throw error;
    }
    return getRow(db, id);
  })();
}

/** Ends a row that is still waiting for its outcome; false when something else already did. */
const finish = (db: Database, id: string, from: readonly string[], state: "sent" | "failed" | "unknown", error: string | null) =>
  db.prepare<(string | null)[]>(`UPDATE queue_starts SET state=?, error=?, updated_at=? WHERE id=? AND state IN (${from.map((value) => `'${value}'`).join(",")})`).run(state, error, new Date().toISOString(), id).changes > 0;

/** Sends the card to the lead it is queued for, when it is that lead's first card. `failed` is a definite failure (a new start may try again); `unknown` is never resent by itself. */
export async function startQueuedCard(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; actor: string; expect?: StartExpectation | undefined }): Promise<QueueStartInfo> {
  const db = bb.storage.database();
  const place = rowOf(db, input.taskId);
  // The destination and stay chosen now travel with the start to the claim, so a removal and a new add during the awaits below cannot redirect it.
  const expect = input.expect ?? (place && place.thread_id !== START_QUEUE ? { threadId: place.thread_id, stay: currentStay(db, input.taskId)?.stay ?? null } : undefined);
  if (place && place.thread_id !== START_QUEUE) {
    // A session that is gone is refused before anything is claimed, with the delegation path's own message.
    const thread = await bb.sdk.threads.get({ threadId: place.thread_id }).catch((error: unknown) => { throw new Error(`The executor ${place.thread_id} cannot be read (${errorMessage(error)}); nothing was sent`); });
    if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") throw new Error(`The executor ${place.thread_id} is archived, deleted or stopping; nothing was sent. Queue the card for a live session first`);
  }
  const row = claim(db, store.tasks, { ...input, expect }, await readFactsIfLimited(bb, store, cardFacts(db, input.taskId)?.projectId ?? ""));
  publishTasksChanged(bb, row.task_id, row.project_id);
  const progress = { stage: "before" as "before" | "sending" | "sent" };
  try {
    await delegateToExistingThread(bb, store, { taskId: row.task_id, threadId: row.thread_id, extraInstructions: row.marker }, {
      // The last point before the transport, with nothing awaited between this check and the send: the claimed destination and stay must still stand.
      beforeSend: () => { if (!stillCurrent(db, row)) throw new Error(STALE_BEFORE_SEND(row.thread_id)); progress.stage = "sending"; },
      afterSend: () => { progress.stage = "sent"; },
      // The row is marked and the card moves in one transaction: neither can happen without the other.
      inTransaction: () => { if (!finish(db, row.id, ["sending"], "sent", null)) throw new Error("the start is no longer waiting for its outcome"); },
      mayMove: () => stillCurrent(db, row),
      onStale: () => cardComment(db, row.task_id, STALE(row.thread_id), new Date().toISOString()),
    });
  } catch (error) {
    const message = errorMessage(error);
    if (getRow(db, row.id).state === "sent") bb.log.warn(`Start of ${row.task_id} to ${row.thread_id} was delivered; what followed failed: ${message}`);
    else {
      // Before the send nothing left; a rejection by the server is definite; anything else may have been delivered.
      const { stage } = progress, definite = stage === "before" || (stage === "sending" && isDefiniteSendFailure(error));
      finish(db, row.id, ["sending"], definite ? "failed" : "unknown", definite ? message : `${message}${stage === "sent" ? " (after the send)" : ""}`);
      publishTasksChanged(bb, row.task_id, row.project_id);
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
  if (thread && thread.archivedAt == null && thread.deletedAt == null) await recordExistingDispatch(bb, store, task, thread, { noticeSkippedMove: false, inTransaction: mark, mayMove: () => stillCurrent(db, row), onStale: () => cardComment(db, row.task_id, LATE(row.thread_id), new Date().toISOString()) });
  else db.transaction(() => { mark(); cardComment(db, row.task_id, LATE(row.thread_id), new Date().toISOString()); })();
  publishTasksChanged(bb, row.task_id, task.projectId);
  publishCommentsChanged(bb, row.task_id);
}

/** The person's answer to an unknown start to a session: it arrived (`sent`), or it did not (`not-sent`, which allows a new start). */
export async function resolveQueueStart(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; outcome: "sent" | "not-sent"; actor: string }): Promise<QueueStartInfo> {
  const db = bb.storage.database();
  const card = cardFacts(db, input.taskId);
  if (!card) throw new Error("Task not found");
  const row = inFlightQueueStart(db, input.taskId);
  if (!row) throw new Error(`${card.key} has no start to a session that is waiting for an answer`);
  if (row.state === "sending") throw new Error(`The start of ${card.key} to ${row.thread_id} is still being sent; wait for its outcome`);
  if (!(input.actor === "owner" || input.actor === row.actor || input.actor === managerOf(db, row.project_id))) throw new Error(`Only the one who started it (${row.actor}), the project's manager or the owner can resolve this start`);
  if (input.outcome === "sent") await confirmSent(bb, store, db, row);
  else {
    db.transaction(() => {
      if (!finish(db, row.id, ["unknown"], "failed", `marked as not sent by ${input.actor}`)) throw new Error("the start is no longer waiting for an answer");
      cardComment(db, row.task_id, `The start to ${row.thread_id} was marked as not sent by ${input.actor}; a new start is allowed.`, new Date().toISOString());
    })();
    publishCommentsChanged(bb, row.task_id);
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
