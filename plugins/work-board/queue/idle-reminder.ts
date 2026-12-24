import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { inspectAdmission, projectHold, readFactsIfLimited } from "../active-limit/admission";
import { factsCover } from "../active-limit/occupancy";
import { getLimit } from "../active-limit/store";
import { activityService } from "../activity";
import type { TasksApiStore } from "../api";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { historyLimits, serialPerThread, withPluginHeader } from "../steer";
import { errorMessage } from "../shared/errors";
import { OPEN_QUESTION_SQL } from "../shared/questions";
import { NOT_ITERATION_QUESTION } from "../db/iteration-questions";
import type { TaskActivity } from "../shared/task-activity";
import { taskMarkdownLink } from "../shared/task-link";
import { autoDispatchEnabled } from "./auto-settings";
import { hostCapacity } from "./capacity";
import { consumeGenerations, generationOf, lastAdmittedSnapshot, qualifies, readySnapshot, recordHeadFacts, type HeadFacts, type HeadId } from "./head-state";
import { inspectStartEligibility } from "./start-eligibility";
import { executorHead, executorQueues, startCommand, startQueueCards, type StartQueueCard } from "./start-queue";
import { episodeOf, endEpisode, reminderSettings, repeatOn } from "./reminder-settings";
import { managerOf, queuePhase, START_QUEUE, zoneOf } from "./store";
import { livePauseSql } from "../pause/live";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// A project that opts in (`queueReminderRepeat`) is reminded by one digest of every ready card while no work is going on. It is reminded again, no
// sooner than `queueReminderIntervalMinutes` after the last reminder, only when something changed for the manager (see `head-state.ts`): the interval
// is a cooldown, and time alone does not qualify. The sweep reads the project once a minute; nothing here starts a card.

/** Two observations further apart than this (a restart, a long read) are not joined: the gap is not charged to anyone. */
export const MAX_OBSERVATION_GAP_MS = 150_000;
const RETENTION_DAYS = 120;
const DAY_MS = 86_400_000;
const OUTSTANDING = "('pending','sending','unknown','failed_on_card','unknown_on_card')";

export interface Head { queue: string; taskId: string; stay: string | null; key: string; title: string; command: string }
/** `idle`: ready cards wait and no session works. `partial`: some queue could not be read, so the time is not measured. */
export type Observation = { state: "idle"; heads: Head[]; partial: boolean; unreadableQueues: string[]; hasSlot: (taskId: string) => boolean; stillWaiting: () => boolean } | { state: "working" } | { state: "none" } | { state: "unknown"; reason: string };

const stores = new WeakMap<BbPluginApi, TasksApiStore>();

/** A card held on purpose stays quiet: an applied pause that has not run out, or an open question for the owner (scheduled and blocked cards are held by the queue itself). */
const isHeld = (db: Database, taskId: string, nowIso: string) => Boolean(db.prepare<[string, string, string], { held: number }>(
  `SELECT 1 AS held FROM task_pauses x WHERE x.task_id=? AND x.applied=1 AND ${livePauseSql("x")}
   UNION ALL SELECT 1 FROM task_questions q WHERE q.task_id=? AND ${NOT_ITERATION_QUESTION} AND ${OPEN_QUESTION_SQL} LIMIT 1`).get(taskId, nowIso, taskId));

/** The cards that could be ready, from the database alone: the first card of each executor queue, and the first start-queue card nothing holds. */
function candidates(db: Database, projectId: string, nowIso: string): { executors: Head[]; start?: StartQueueCard } {
  const executors: Head[] = [];
  for (const threadId of executorQueues(db, projectId)) {
    const head = executorHead(db, projectId, threadId);
    if (head && !isHeld(db, head.taskId, nowIso)) executors.push({ queue: threadId, taskId: head.taskId, stay: head.stayId, key: head.key, title: head.title, command: `bb work-board start ${head.key}` });
  }
  const start = autoDispatchEnabled(db, projectId)
    ? undefined
    : startQueueCards(db, projectId).find((card) => !card.blockedBy.length && !card.startState && !isHeld(db, card.taskId, nowIso));
  return { executors, ...(start ? { start } : {}) };
}

/**
 * Whether ready cards wait with nothing going on. Only a card positively ready counts (a start head waits for confirmed room); a read that
 * fails is `unknown` and proves neither work nor idleness. The queues are looked at again after the reads.
 */
export async function observeProject(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs = Date.now()): Promise<Observation> {
  return (await observe(bb, store, projectId, nowMs)).seen;
}

/** The observation together with what it verified about capacity, captured where each fact is read, before the result is reduced to none or working. */
async function observe(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs: number): Promise<{ seen: Observation; facts: HeadFacts }> {
  const facts: HeadFacts = { eligible: [], blocked: [] };
  return { seen: await observeInto(bb, store, projectId, nowMs, facts), facts };
}

async function observeInto(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs: number, facts: HeadFacts): Promise<Observation> {
  const db = bb.storage.database();
  const first = candidates(db, projectId, new Date(nowMs).toISOString());
  const heads = [...first.executors];
  const checks: (() => boolean)[] = [];
  let unreadable = "", startProof: (() => boolean) | undefined;
  if (first.start) {
    const proof = await inspectStartEligibility(bb, first.start.taskId);
    if (proof.kind === "unknown") unreadable = `${first.start.key} could not be verified`;
    else if (proof.kind === "waiting" && proof.current()) {
      startProof = proof.current;
      const capacity = await hostCapacity(bb, projectId, nowMs);
      if (capacity.state === "free") {
        heads.unshift({ queue: START_QUEUE, taskId: first.start.taskId, stay: first.start.stayId, key: first.start.key, title: first.start.title, command: (await startCommand(bb, projectId, first.start.key)).command });
        checks.push(proof.current);
      } else if (capacity.state === "full") facts.blocked.push({ queue: START_QUEUE, taskId: first.start.taskId, stay: first.start.stayId, proof: proof.current });
      else unreadable = `capacity unknown: ${capacity.reason}`;
    }
  }
  if (!heads.length) return unreadable ? { state: "unknown", reason: unreadable } : { state: "none" };
  // The project's limit is read and its blocks captured before the activity decides working or idle: a verified block is a fact whatever the sessions do.
  const limited = await readFactsIfLimited(bb, store, projectId);
  const admissionUnknown = () => getLimit(db, projectId).limit !== null && limited.verified !== true;
  const hasSlot = (taskId: string) => getLimit(db, projectId).limit === null
    || (limited.verified === true && !projectHold(db, taskId, limited.facts, limited.verified));
  // A limit fact (a block or its clearance) is written only from a count the host verified in full: its read covered every card that has a link, and the
  // occupancy computed from it saw no link change since. A link that appeared or changed during the read is counted from local rows, which is a safe
  // answer for this decision but proves neither a block nor a clearance. Without a limit there is nothing to verify.
  const limitSure = (taskId: string) => {
    if (getLimit(db, projectId).limit === null) return true;
    if (limited.verified !== true || !limited.facts || !factsCover(db, projectId, limited.facts)) return false;
    const result = inspectAdmission(db, taskId, limited.facts, limited.verified);
    return result.kind === "off" || result.kind === "exempt" || result.occupancy.verified;
  };
  // A fact carries what it rests on, checked again when it is written, whatever the observation turns out to be: a start head's waiting proof, and the limit's verification.
  const proofOf = (head: Head) => () => limitSure(head.taskId) && (head.queue === START_QUEUE && startProof ? startProof() : true);
  if (!admissionUnknown()) for (const head of heads) if (!hasSlot(head.taskId) && limitSure(head.taskId)) facts.blocked.push({ queue: head.queue, taskId: head.taskId, stay: head.stay, proof: proofOf(head) });
  const zone = zoneOf(db, projectId);
  const ids = db.prepare<[string], { id: string; status: string }>("SELECT t.id, t.status FROM tasks t WHERE t.project_id=? AND t.archived_at IS NULL AND EXISTS (SELECT 1 FROM task_threads l WHERE l.task_id=t.id)")
    .all(projectId).filter((row) => queuePhase(zone, row.status) !== "closed").map((row) => row.id);
  const activity: Map<string, TaskActivity> = ids.length ? await activityService(bb, store).metadata(ids) : new Map();
  let incomplete = false;
  for (const task of activity.values()) {
    if (task.sessions.some((session) => session.role === "worker" && session.state === "working")) return { state: "working" };
    if (task.diagnostics && !task.diagnostics.complete) incomplete = true;
  }
  if (incomplete) return { state: "unknown", reason: "session activity could not be read completely" };
  if (admissionUnknown()) return { state: "unknown", reason: "active-card occupancy could not be verified" };
  const again = candidates(db, projectId, new Date().toISOString());
  const same = (head: Head) => head.queue === START_QUEUE ? again.start?.taskId === head.taskId && again.start.stayId === head.stay
    : again.executors.some((other) => other.queue === head.queue && other.taskId === head.taskId && other.stay === head.stay);
  if (!heads.every(same) || !checks.every((check) => check())) return { state: "unknown", reason: "the queues changed while they were read" };
  const admitted = heads.filter((head) => hasSlot(head.taskId));
  if (!admitted.length) return unreadable ? { state: "unknown", reason: unreadable } : { state: "none" };
  facts.eligible.push(...admitted.filter((head) => limitSure(head.taskId)).map((head) => ({ queue: head.queue, taskId: head.taskId, stay: head.stay, proof: proofOf(head) })));
  return { state: "idle", heads: admitted, partial: unreadable !== "", unreadableQueues: unreadable ? [START_QUEUE] : [], hasSlot, stillWaiting: () => checks.every((check) => check()) };
}

/** Whether a head is still the first card of its queue now (database facts only). */
function standing(db: Database, projectId: string, head: HeadId, now = candidates(db, projectId, new Date().toISOString())): boolean {
  return head.queue === START_QUEUE ? now.start?.taskId === head.taskId && now.start.stayId === head.stay
    : now.executors.some((other) => other.queue === head.queue && other.taskId === head.taskId && other.stay === head.stay);
}

/**
 * `observeProject`, and what it verified is written for the project's manager: the durable eligibility that tells a capacity transition from
 * ordinary work, a pause or a read that failed. Identities are checked again after the reads, so a head that left is never recorded.
 */
async function observeRecorded(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs = Date.now()): Promise<Observation> {
  const { seen, facts } = await observe(bb, store, projectId, nowMs);
  const db = bb.storage.database(), recipient = managerOf(db, projectId);
  if (recipient && repeatOn(db, projectId) && (facts.eligible.length || facts.blocked.length)) {
    const now = candidates(db, projectId, new Date().toISOString());
    recordHeadFacts(db, projectId, recipient, { eligible: facts.eligible.filter((head) => standing(db, projectId, head, now) && (head.proof?.() ?? true)), blocked: facts.blocked.filter((head) => standing(db, projectId, head, now) && (head.proof?.() ?? true)) }, new Date(nowMs).toISOString());
  }
  return seen;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Charges the time between two observations to the day it fell on, splitting at UTC midnight: to the project once (idle-ready time) and to
 * each queue whose head is the same card at both ends. A gap too long to trust, or with no common head, charges nothing.
 */
function account(db: Database, projectId: string, fromMs: number, before: Record<string, string>, toMs: number, after: Record<string, string>): void {
  if (toMs <= fromMs || toMs - fromMs > MAX_OBSERVATION_GAP_MS) return;
  const common = Object.keys(after).filter((queue) => before[queue] === after[queue]);
  if (!common.length) return;
  for (let start = fromMs; start < toMs;) {
    const day = dayOf(start), end = Math.min(toMs, Date.parse(`${day}T00:00:00Z`) + DAY_MS), ms = end - start;
    db.prepare<[string, string, number]>("INSERT INTO queue_idle_days(project_id, day, idle_ms) VALUES (?,?,?) ON CONFLICT(project_id, day) DO UPDATE SET idle_ms=idle_ms+excluded.idle_ms").run(projectId, day, ms);
    for (const queue of common) db.prepare<[string, string, string, number]>("INSERT INTO queue_idle_head_days(project_id, day, queue, head_ms) VALUES (?,?,?,?) ON CONFLICT(project_id, day, queue) DO UPDATE SET head_ms=head_ms+excluded.head_ms").run(projectId, day, queue, ms);
    start = end;
  }
  const oldest = dayOf(toMs - RETENTION_DAYS * DAY_MS);
  db.prepare<[string]>("DELETE FROM queue_idle_days WHERE day<?").run(oldest);
  db.prepare<[string]>("DELETE FROM queue_idle_head_days WHERE day<?").run(oldest);
}

const stayKey = (taskId: string, stay: string) => `${taskId}:${stay}`;
type Reminders = ReadonlyMap<string, number>;

/** The open episode's start, the stable bound for a confirmation stamped in the future; `nowMs` when no episode is open yet. */
const episodeStartMs = (db: Database, projectId: string, nowMs: number) => Math.min(nowMs, Date.parse(episodeOf(db, projectId)?.started_at ?? "") || nowMs);

/**
 * When each head's stay was last reminded (ms): a sent per-stay reminder, or a digest the manager's turn admitted.
 * `one_start_reminder` keeps only the first ledger row of a stay, so the repeated digests of the last interval are read from `queue_digests`
 * (one query, filtered by time before any detail is parsed; an older one cannot matter). A digest never admitted (removed unread, or its manager
 * changed) is not a reminder, and neither is `exceptDigest`, the unread digest being checked. A head with no entry was never reminded in this stay.
 * A confirmation stamped after `nowMs` (a clock set back) is not trusted: any confirmation not in the future wins over it, and a head that has
 * only such evidence counts from `episodeStart`, a bound that is not in the future and does not move while the episode lasts. Such a stamp stops
 * mattering once the clock passes it, so the wait is bounded.
 */
function lastReminders(db: Database, projectId: string, heads: readonly Head[], nowMs: number, intervalMs: number, episodeStart: number, exceptDigest = "-"): Reminders {
  const since = new Date(nowMs - intervalMs).toISOString(), found = new Map<string, number>(), skewed = new Set<string>();
  const note = (taskId: string, stay: string, iso: string | null) => {
    const raw = iso ? Date.parse(iso) : 0, key = stayKey(taskId, stay);
    if (raw > nowMs) skewed.add(key);
    else if (raw > (found.get(key) ?? 0)) found.set(key, raw);
  };
  const wanted = new Set(heads.flatMap((head) => head.stay ? [stayKey(head.taskId, head.stay)] : []));
  for (const head of heads) if (head.stay) note(head.taskId, head.stay, db.prepare<[string, string, string], { at: string | null }>("SELECT MAX(created_at) AS at FROM task_start_reminders WHERE task_id=? AND stay_id=? AND state='sent' AND COALESCE(json_extract(detail,'$.digest'),'')<>?").get(head.taskId, head.stay, exceptDigest)?.at ?? null);
  for (const row of db.prepare<[string, string, string], { admitted_at: string; detail: string }>("SELECT admitted_at, detail FROM queue_digests WHERE project_id=? AND state='sent' AND admitted_at>? AND digest_id<>?").all(projectId, since, exceptDigest))
    for (const head of (JSON.parse(row.detail) as DigestDetail).heads) if (head.stay && wanted.has(stayKey(head.taskId, head.stay))) note(head.taskId, head.stay, row.admitted_at);
  // The ledger cannot always hold a digest's confirmation (an earlier unsent row of the stay owns its unique slot), and a digest older than the
  // interval is not scanned above. When another head is still cooling, such a head is looked up in the whole digest history (not in the future),
  // so that it is not taken for a new stay and sent alone ahead of the head that waits. Without a cooling head nothing is lost.
  const cooling = [...found.values()].some((at) => at + intervalMs > nowMs) || (skewed.size > 0 && episodeStart + intervalMs > nowMs);
  if (cooling) for (const head of heads) {
    if (!head.stay || found.has(stayKey(head.taskId, head.stay))) continue;
    const row = db.prepare<[string, string, string, string, string], { admitted_at: string }>("SELECT admitted_at FROM queue_digests WHERE project_id=? AND state='sent' AND admitted_at IS NOT NULL AND admitted_at<=? AND digest_id<>? AND EXISTS (SELECT 1 FROM json_each(queue_digests.detail, '$.heads') h WHERE json_extract(h.value, '$.taskId')=? AND json_extract(h.value, '$.stay')=?) ORDER BY admitted_at DESC LIMIT 1")
      .get(projectId, new Date(nowMs).toISOString(), exceptDigest, head.taskId, head.stay);
    note(head.taskId, head.stay, row?.admitted_at ?? null);
  }
  for (const key of skewed) if (!found.has(key)) found.set(key, Math.min(episodeStart, nowMs));
  return found;
}
const lastOf = (reminders: Reminders, head: Head) => head.stay ? reminders.get(stayKey(head.taskId, head.stay)) : undefined;
/** The heads a digest may name now: those never reminded in this stay, or not for a whole interval (exactly one interval ago counts as due). */
const dueHeads = <H extends Head>(reminders: Reminders, heads: readonly H[], nowMs: number, intervalMs: number) =>
  heads.filter((head) => (lastOf(reminders, head) ?? -Infinity) + intervalMs <= nowMs);

/**
 * Whether the project's shared deadline is met. An episode that has sent a digest waits one interval from it. One with no send yet is due
 * at once when a ready head was never reminded in its stay (a new stay); otherwise, when every ready head was reminded, one interval after
 * the latest of those reminders. It is judged again from the heads ready now, so a new stay that left before the send justifies nothing.
 */
function episodeDue(anchorAt: string | null, reminders: Reminders, heads: readonly Head[], nowMs: number, intervalMs: number): boolean {
  if (anchorAt) return Date.parse(anchorAt) + intervalMs <= nowMs;
  const times = heads.map((head) => lastOf(reminders, head));
  return times.some((at) => at === undefined) || Math.max(...(times as number[])) + intervalMs <= nowMs;
}

/** Every card the digest names is still due (the unread digest itself is not a reminder): the interval may have grown since it was written. */
function namedHeadsDue(db: Database, projectId: string, detail: DigestDetail, digestId: string): boolean {
  const nowMs = Date.now(), intervalMs = reminderSettings(db, projectId).intervalMinutes * 60_000;
  return dueHeads(lastReminders(db, projectId, detail.heads, nowMs, intervalMs, episodeStartMs(db, projectId, nowMs), digestId), detail.heads, nowMs, intervalMs).length === detail.heads.length;
}

/**
 * The first deadline of a new episode, so that short work bursts do not restart the wait: when every ready head was reminded in its stay, the
 * latest of those reminders (the digest names them together then); a head never reminded, or none within the last interval, is due at once.
 */
function seedAnchor(reminders: Reminders, heads: readonly Head[], nowMs: number, intervalMs: number): string | null {
  const times = heads.map((head) => lastOf(reminders, head));
  if (!heads.length || times.some((at) => at === undefined)) return null;
  const latest = Math.max(...(times as number[]));
  return latest + intervalMs > nowMs ? new Date(latest).toISOString() : null;
}

/** `generation`: the head's verified capacity transitions when the digest was written, the snapshot an admission consumes (absent in digests from before). */
interface DigestHead { queue: string; taskId: string; stay: string | null; key: string; title: string; command: string; generation?: number }
/** `ready`: every head that was verified ready when the digest was written, named or cooling; the baseline of the next identity comparison. */
interface DigestDetail { prefix: string; intervalMinutes: number; heads: DigestHead[]; ready?: HeadId[] }
type DigestRow = NoticeRow & { digest_id: string; cause: string; detail: string; created_at: string; queued_message_id: string | null; waiting: number; episode_id: string | null; admitted_at: string | null; unreadable_since: string | null };
const headsOf = (db: Database, projectId: string, heads: readonly Head[], recipient: string | null | undefined): DigestHead[] => {
  return heads.map(({ queue, taskId, stay, key, title, command }) => ({ queue, taskId, stay, key, title, command, ...(recipient ? { generation: generationOf(db, projectId, recipient, { queue, taskId, stay }) } : {}) }));
};

/** Every card the digest names is still a head that can start now (database facts only; the caller has just read the rest). */
function namedHeadsReady(db: Database, projectId: string, detail: DigestDetail): boolean {
  const now = candidates(db, projectId, new Date().toISOString());
  return detail.heads.length > 0 && detail.heads.every((head) => !head.taskId ? false : head.queue === START_QUEUE
    ? now.start?.taskId === head.taskId && now.start.stayId === head.stay
    : now.executors.some((other) => other.queue === head.queue && other.taskId === head.taskId && other.stay === head.stay));
}

/**
 * Whether a digest the manager has not read yet still stands in its queue. A digest is held from its confirmed enqueue until its queued row
 * is seen gone; an unreadable queue never releases it. A digest addressed to a thread that is no longer the manager is not held (the gate
 * withdraws it there).
 */
async function trimQueuedMixedDigest(bb: BbPluginApi, db: Database, row: DigestRow, threadId: string): Promise<"none" | "empty" | "trimmed" | "already_trimmed" | "unreadable"> {
  if (!autoDispatchEnabled(db, row.project_id)) return "none";
  const detail = JSON.parse(row.detail) as DigestDetail;
  if (!detail.heads.some((head) => head.queue === START_QUEUE)) return "none";
  const remaining = detail.heads.filter((head) => head.queue !== START_QUEUE);
  if (!remaining.length) return "empty";
  const nextDetail: DigestDetail = {
    ...detail,
    heads: remaining,
    ...(detail.ready ? { ready: detail.ready.filter((head) => head.queue !== START_QUEUE) } : {}),
  };
  const nextBody = withPluginHeader(bb.pluginId, `${digestText(db, { ...row, detail: JSON.stringify(nextDetail) })}\n\n${digestMarker}${row.digest_id} -->`);
  try {
    let outcome: "trimmed" | "already_trimmed" = "already_trimmed";
    await serialPerThread(threadId, async () => {
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      const msg = (row.queued_message_id ? queued.find((entry) => entry.id === row.queued_message_id) : undefined)
        ?? queued.find((entry) => entry.content.some((part) => part.type === "text" && part.text.includes(`${digestMarker}${row.digest_id} -->`)));
      if (!msg) return;
      await bb.sdk.threads.queuedMessages.update({
        threadId,
        queuedMessageId: msg.id,
        expectedUpdatedAt: msg.updatedAt,
        input: [{ type: "text", text: nextBody, mentions: [] }],
      });
      db.prepare<[string, string]>("UPDATE queue_digests SET detail=? WHERE digest_id=?").run(JSON.stringify(nextDetail), row.digest_id);
      outcome = "trimmed";
    });
    return outcome;
  } catch (error) {
    bb.log.warn(`queue reminder ${row.digest_id}: could not trim unassigned entries (${errorMessage(error)})`);
    return "unreadable";
  }
}

async function digestStillQueued(bb: BbPluginApi, projectId: string, nowMs: number): Promise<boolean> {
  const db = bb.storage.database();
  const rows = db.prepare<[string], DigestRow>("SELECT * FROM queue_digests WHERE project_id=? AND waiting=1").all(projectId);
  let held = false;
  const release = (id: string) => { db.prepare<[string]>("UPDATE queue_digests SET waiting=0, unreadable_since=NULL WHERE digest_id=?").run(id); unreadableWarned.delete(id); };
  for (const row of rows) {
    if (!row.recipient || !row.queued_message_id || row.recipient !== managerOf(db, projectId)) { release(row.digest_id); continue; }
    try {
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId: row.recipient, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
      if (row.unreadable_since) db.prepare<[string]>("UPDATE queue_digests SET unreadable_since=NULL WHERE digest_id=?").run(row.digest_id);
      unreadableWarned.delete(row.digest_id);
      if (queued.some((message) => message.id === row.queued_message_id)) {
        const trimmed = await trimQueuedMixedDigest(bb, db, row, row.recipient);
        if (trimmed === "empty") {
          await serialPerThread(row.recipient, async () => {
            const latest = (await bb.sdk.threads.queuedMessages.list({ threadId: row.recipient!, signal: AbortSignal.timeout(historyLimits.readTimeoutMs) })).find((m) => m.id === row.queued_message_id);
            if (latest) await bb.sdk.threads.queuedMessages.delete({ threadId: row.recipient!, queuedMessageId: latest.id });
          }).catch(() => undefined);
          db.prepare<[string]>("UPDATE queue_digests SET state='canceled', waiting=0, unreadable_since=NULL WHERE digest_id=?").run(row.digest_id);
          unreadableWarned.delete(row.digest_id);
        } else {
          held = true;
        }
      } else {
        release(row.digest_id);
      }
    } catch (error) {
      held = true;
      const since = row.unreadable_since ?? new Date(nowMs).toISOString();
      if (!row.unreadable_since) db.prepare<[string, string]>("UPDATE queue_digests SET unreadable_since=? WHERE digest_id=?").run(since, row.digest_id);
      // One warning per hour per digest once the queue has stayed unreadable for half an hour; the hold stays.
      const quiet = nowMs - (unreadableWarned.get(row.digest_id) ?? 0) < UNREADABLE_WARN_EVERY_MS;
      if (nowMs - Date.parse(since) >= UNREADABLE_WARN_AFTER_MS && !quiet) {
        unreadableWarned.set(row.digest_id, nowMs);
        bb.log.warn(`queue reminder ${row.digest_id}: the queue of ${row.recipient} has been unreadable for ${Math.round((nowMs - Date.parse(since)) / 60_000)} minutes (${errorMessage(error)}); the next digest stays held`);
      }
    }
  }
  return held;
}
const UNREADABLE_WARN_AFTER_MS = 30 * 60_000, UNREADABLE_WARN_EVERY_MS = 60 * 60_000;
const unreadableWarned = new Map<string, number>();

/** Writes the per-stay ledger for the stays a digest named, once the manager's turn admitted it and it is confirmed: only then is the stay reminded. */
function ledgerDigest(db: Database, digestId: string): void {
  const row = db.prepare<[string], DigestRow>("SELECT * FROM queue_digests WHERE digest_id=?").get(digestId);
  if (!row || row.state !== "sent" || !row.admitted_at) return;
  const at = row.admitted_at;
  // Admitted: the transitions the notice included are told now, no later.
  if (row.recipient) consumeGenerations(db, row.project_id, row.recipient, (JSON.parse(row.detail) as DigestDetail).heads, at);
  for (const head of (JSON.parse(row.detail) as DigestDetail).heads) {
    if (!head.stay) continue;
    const detail = JSON.stringify({ title: head.title, host: "", command: head.command, gate: false, digest: row.digest_id, ...(head.queue === START_QUEUE ? {} : { executor: head.queue }) });
    db.prepare<(string | null)[]>("INSERT OR IGNORE INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, attempts, recipient, attempted_at) VALUES (?,?,?,?,?,'ready',?,'owner',?,'sent',1,?,?)")
      .run(randomUUID(), row.project_id, head.taskId, head.key, head.stay, detail, at, row.recipient, at);
  }
}

/** The manager's turn admitted these digests (the pre-turn gate let them through): they were received, so they no longer hold the next one and their stays count as reminded. */
export function markDigestsAdmitted(bb: BbPluginApi, ids: readonly string[]): void {
  const db = bb.storage.database();
  db.transaction(() => {
    for (const id of ids) {
      db.prepare<[string, string]>("UPDATE queue_digests SET admitted_at=COALESCE(admitted_at, ?), waiting=0 WHERE digest_id=?").run(new Date().toISOString(), id);
      ledgerDigest(db, id);
    }
  })();
}

const digestMarker = "<!-- work-board-queue-digest:";
const digestId = /<!-- work-board-queue-digest:([^\s]+) -->/;
export const isQueueDigest = (text: string) => text.includes(digestMarker);

function digestText(_db: Database, row: DigestRow): string {
  const detail = JSON.parse(row.detail) as DigestDetail;
  const why = row.cause === "interval_elapsed" ? "Reminding again: the ready cards changed since the last reminder." : "No work is going on, and these are waiting.";
  const lines = detail.heads.map((head) => `- ${taskMarkdownLink(head.key)} · ${head.title} (${head.queue === START_QUEUE ? "start queue" : `queue of ${head.queue}`}): \`${head.command}\``);
  return `${detail.heads.length} ready card${detail.heads.length === 1 ? " is" : "s are"} waiting in ${detail.prefix}. ${why}\n${lines.join("\n")}\nNothing was started. To keep a card quiet on purpose, pause it; this repeats, no more often than every ${detail.intervalMinutes} minutes, only when the ready cards change while the project stays idle.`;
}

/** The project still repeats and is in the very idle episode the digest was written in: a later episode with the same heads never revives it. */
const stillIdle = (db: Database, projectId: string, episodeId: string | null) => repeatOn(db, projectId) && Boolean(episodeId) && episodeOf(db, projectId)?.episode_id === episodeId;
const logSettled = (bb: BbPluginApi, row: Pick<DigestRow, "digest_id" | "cause" | "detail">, outcome: string) => {
  const detail = JSON.parse(row.detail) as DigestDetail;
  bb.log.info(`queue reminder ${row.digest_id} for ${detail.prefix}: cause=${row.cause} ready=${detail.heads.map((head) => head.key).join(",")} outcome=${outcome}`);
};

/** Whether some head the digest names has something new for the manager, is still the first of its queue, and is eligible: the decision made before the write. */
function digestQualifies(db: Database, projectId: string, heads: readonly HeadId[], recipient: string | null | undefined): boolean {
  // The baseline is the recipient's, and the recipient must still be the manager: a digest goes to the thread the sender chose, whoever the manager is now.
  if (!recipient || managerOf(db, projectId) !== recipient) return false;
  const now = candidates(db, projectId, new Date().toISOString()), snapshot = lastAdmittedSnapshot(db, projectId, recipient);
  return heads.some((head) => standing(db, projectId, head, now) && qualifies(db, projectId, recipient, head, snapshot));
}
/** Unsent digests found to have nothing new to say; they are canceled through the unsent path of the delivery (`stale`). Lost on a restart, when the row is judged again. */
const unqualified = new Set<string>();
/** A suppressed reminder is logged once per cooldown of its episode, not at every sweep. */
const suppressedAt = new Map<string, string>();
/** What a restart forgets: the unsent digests found stale, the suppression log marks and the unreadable-queue warnings. Nothing durable is kept here, so tests use it to restart. */
export function resetReminderMemory(): void { unqualified.clear(); suppressedAt.clear(); unreadableWarned.clear(); }
function noteSuppressed(bb: BbPluginApi, db: Database, projectId: string, prefix: string, heads: readonly { key: string }[]): void {
  const episode = episodeOf(db, projectId), mark = `${episode?.episode_id ?? "-"}|${episode?.anchor_at ?? "-"}`;
  if (suppressedAt.get(projectId) === mark) return;
  suppressedAt.set(projectId, mark);
  bb.log.info(`queue reminder for ${prefix}: ready=${heads.map((head) => head.key).join(",")} outcome=suppressed (nothing changed since the last reminder)`);
}

const drainDigests = createOnceNotices<DigestRow>({
  table: "queue_digests", key: "digest_id", order: "created_at", label: "Queue reminder",
  marker: (row) => `${digestMarker}${row.digest_id} -->`, text: digestText, managerOnly: true, cardless: true,
  stale: (db, row) => !stillIdle(db, row.project_id, row.episode_id) || unqualified.has(row.digest_id),
  async ready(bb, row, resolved) {
    const db = bb.storage.database(), store = stores.get(bb);
    if (!store) return undefined;
    const seen = await observeRecorded(bb, store, row.project_id);
    if (seen.state === "unknown") return undefined;
    if (seen.state !== "idle") { for (const gone of endEpisode(db, row.project_id)) logSettled(bb, gone, "canceled: no ready card or work started"); return undefined; }
    // The cards named are the ones ready now and not reminded within the interval, not the ones ready when the row was written; none left: nothing is sent.
    const detail = JSON.parse(row.detail) as DigestDetail;
    const intervalMinutes = reminderSettings(db, row.project_id).intervalMinutes, nowMs = Date.now(), intervalMs = intervalMinutes * 60_000;
    const reminders = lastReminders(db, row.project_id, seen.heads, nowMs, intervalMs, episodeStartMs(db, row.project_id, nowMs));
    // The reason it was written may be gone (the new stay left): the shared deadline is judged again, then the heads that may be named.
    const heads = dueHeads(reminders, seen.heads, nowMs, intervalMs);
    if (!heads.length || !episodeDue(episodeOf(db, row.project_id)?.anchor_at ?? null, reminders, seen.heads, nowMs, intervalMs)) return undefined;
    // Everything below is about the thread the sender resolved and will write to. If the manager changed during the reads, that thread is no longer the
    // one the project reminds: nothing is decided for it, and the next pass resolves the new manager.
    const to = resolved ?? managerOf(db, row.project_id);
    if (!to || managerOf(db, row.project_id) !== to) return undefined;
    // The change that justified the row may be gone (a head left, the capacity blocked again): an unattempted row with nothing new is canceled, one
    // already attempted is held as before. Either way nothing is written, and the manager gets no turn for it.
    if (!digestQualifies(db, row.project_id, heads, to)) {
      if (row.attempts === 0) unqualified.add(row.digest_id);
      noteSuppressed(bb, db, row.project_id, detail.prefix, heads);
      return undefined;
    }
    // The text states the interval in force now, not the one the row was written with.
    detail.heads = headsOf(db, row.project_id, heads, to); detail.intervalMinutes = intervalMinutes; detail.ready = readySnapshot(db, row.project_id, to, seen.heads, heads, seen.unreadableQueues);
    db.prepare<[string, string]>("UPDATE queue_digests SET detail=? WHERE digest_id=?").run(JSON.stringify(detail), row.digest_id);
    row.detail = JSON.stringify(detail);
    // Checked once more right before the write, after the reads above: the idle period, the slots and the change itself must still hold.
    // A start head the digest names must still be waiting: an executor may attach during the transport's own host reads, with the queue row still standing.
    return () => stillIdle(db, row.project_id, row.episode_id) && detail.heads.every((head) => seen.hasSlot(head.taskId)) && (!detail.heads.some((head) => head.queue === START_QUEUE) || seen.stillWaiting()) && digestQualifies(db, row.project_id, detail.heads, to);
  },
  settled(bb, db, row, outcome, receipt) {
    if (outcome === "sent") {
      const at = row.attempted_at ?? new Date().toISOString();
      db.transaction(() => {
        // A row still in the manager's queue holds the next digest back until it is seen gone; one dispatched at once is already read.
        const queued = receipt?.outcome === "queued" || receipt?.outcome === "appended" ? receipt.queuedMessageId : null;
        db.prepare<[string | null, number, string]>("UPDATE queue_digests SET queued_message_id=?, waiting=? WHERE digest_id=?").run(queued, queued ? 1 : 0, row.digest_id);
        // Dispatched at once means the manager's turn took it: that is an admission. A queued row counts in the ledger only when the gate admits it.
        if (receipt?.outcome === "inline") db.prepare<[string, string]>("UPDATE queue_digests SET admitted_at=COALESCE(admitted_at, ?) WHERE digest_id=?").run(at, row.digest_id);
        ledgerDigest(db, row.digest_id);
        db.prepare<[string, string]>("UPDATE queue_idle_episodes SET anchor_at=? WHERE project_id=?").run(at, row.project_id);
        db.prepare<[string, string]>("INSERT INTO queue_idle_days(project_id, day, reminders) VALUES (?,?,1) ON CONFLICT(project_id, day) DO UPDATE SET reminders=reminders+1").run(row.project_id, at.slice(0, 10));
      })();
    }
    const suppressed = unqualified.delete(row.digest_id);
    logSettled(bb, row, outcome === "sent" ? "queued in the manager's session" : suppressed ? "suppressed: nothing changed since the last reminder" : outcome === "canceled" ? "canceled before it was written" : "not confirmed after an hour");
  },
});

/** The pre-turn gate's view of a queued digest: still true only while the project is idle with ready cards. */
export async function inspectQueuedDigest(bb: BbPluginApi, text: string, threadId: string) {
  const db = bb.storage.database(), id = digestId.exec(text)?.[1];
  if (!id) return null;
  const row = db.prepare<[string], DigestRow>("SELECT * FROM queue_digests WHERE digest_id=?").get(id);
  if (!row) return { state: "stale", key: "" } as const;
  const key = row.task_key, detail = JSON.parse(row.detail) as DigestDetail;
  // Addressed to this thread, which is still the project's manager, and still the digest of an idle period.
  const mine = () => row.recipient === threadId && managerOf(db, row.project_id) === threadId && stillIdle(db, row.project_id, row.episode_id);
  if (!mine()) return { state: "stale", key } as const;
  const auto = autoDispatchEnabled(db, row.project_id);
  const effectiveHeads = auto ? detail.heads.filter((head) => head.queue !== START_QUEUE) : detail.heads;
  if (!effectiveHeads.length) return { state: "stale", key } as const;
  const store = stores.get(bb);
  const seen = store ? await observeProject(bb, store, row.project_id).catch(() => null) : null;
  if (!seen || seen.state === "unknown") return { state: "unknown", key } as const;
  if (seen.state !== "idle") { endEpisode(db, row.project_id); return { state: "stale", key } as const; }
  // Every retained card must still be ready now.
  const ready = (head: DigestHead) => seen.heads.some((other) => other.queue === head.queue && other.taskId === head.taskId && other.stay === head.stay);
  const effectiveDetail = auto ? { ...detail, heads: effectiveHeads } : detail;
  if (!effectiveHeads.every(ready) || !namedHeadsDue(db, row.project_id, effectiveDetail, row.digest_id)) return { state: "stale", key } as const;
  if (auto && detail.heads.some((head) => head.queue === START_QUEUE)) {
    const trimmed = await trimQueuedMixedDigest(bb, db, row, threadId);
    if (trimmed === "empty" || trimmed === "already_trimmed") return { state: "stale", key } as const;
    if (trimmed === "unreadable") return { state: "unknown", key } as const;
    if (trimmed === "trimmed") return { state: "trimmed", key } as const;
  }
  return { state: "valid", key, digestId: row.digest_id, current: () => mine() && namedHeadsReady(db, row.project_id, effectiveDetail) && namedHeadsDue(db, row.project_id, effectiveDetail, row.digest_id) && effectiveHeads.every((head) => seen.hasSlot(head.taskId)) } as const;
}

async function advance(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs: number): Promise<void> {
  const db = bb.storage.database();
  const waiting = await digestStillQueued(bb, projectId, nowMs);
  const seen = await observeRecorded(bb, store, projectId, nowMs);
  const settings = reminderSettings(db, projectId);
  if (!settings.repeat) return;
  const at = new Date(nowMs).toISOString();
  db.transaction(() => {
    if (seen.state === "none" || seen.state === "working") {
      for (const gone of endEpisode(db, projectId)) logSettled(bb, gone, `canceled: ${seen.state === "working" ? "work started" : "no ready card"}`);
      return;
    }
    // An unreadable observation delays a send and breaks the measured run; it neither ends the episode nor makes a reminder due.
    if (seen.state === "unknown") { db.prepare<[string]>("UPDATE queue_idle_episodes SET observed_at=NULL, observed_heads=NULL WHERE project_id=?").run(projectId); return; }
    // Everything above was read before the queues were last looked at: the heads must still stand, the setting still on.
    const now = candidates(db, projectId, at);
    if (!seen.heads.every((head) => head.queue === START_QUEUE ? now.start?.taskId === head.taskId : now.executors.some((other) => other.queue === head.queue && other.taskId === head.taskId))) return;
    let episode = episodeOf(db, projectId);
    const intervalMs = settings.intervalMinutes * 60_000;
    const reminders = lastReminders(db, projectId, seen.heads, nowMs, intervalMs, episode ? Date.parse(episode.started_at) : nowMs);
    if (!episode) {
      db.prepare<[string, string, string, string | null]>("INSERT INTO queue_idle_episodes(project_id, episode_id, started_at, anchor_at) VALUES (?,?,?,?)").run(projectId, randomUUID(), at, seedAnchor(reminders, seen.heads, nowMs, intervalMs));
      episode = episodeOf(db, projectId)!;
    }
    const heads = Object.fromEntries(seen.heads.map((head) => [head.queue, head.key]));
    if (!seen.partial && episode.observed_at && episode.observed_heads) account(db, projectId, Date.parse(episode.observed_at), JSON.parse(episode.observed_heads) as Record<string, string>, nowMs, heads);
    db.prepare<[string | null, string | null, string]>("UPDATE queue_idle_episodes SET observed_at=?, observed_heads=? WHERE project_id=?").run(seen.partial ? null : at, seen.partial ? null : JSON.stringify(heads), projectId);
    if (!episodeDue(episode.anchor_at, reminders, seen.heads, nowMs, intervalMs) || waiting || !managerOf(db, projectId) || db.prepare<[string]>(`SELECT 1 FROM queue_digests WHERE project_id=? AND state IN ${OUTSTANDING}`).get(projectId)) return;
    // The project's shared deadline is met; a head reminded within the last interval (before this episode too) is not named again.
    const named = dueHeads(reminders, seen.heads, nowMs, intervalMs);
    if (!named.length) return;
    const prefix = db.prepare<[string], { prefix: string }>("SELECT prefix FROM projects WHERE id=?").get(projectId)!.prefix;
    // The deadline only opens the door: the manager is told again only when a head is new to them or came back from a verified capacity block.
    const recipient = managerOf(db, projectId);
    if (!digestQualifies(db, projectId, named, recipient)) { noteSuppressed(bb, db, projectId, prefix, named); return; }
    const cause = episode.anchor_at ? "interval_elapsed" : "initial_idle_ready";
    const detail: DigestDetail = { prefix, intervalMinutes: settings.intervalMinutes, heads: headsOf(db, projectId, named, recipient), ready: readySnapshot(db, projectId, recipient!, seen.heads, named, seen.unreadableQueues) };
    const id = randomUUID();
    db.prepare<(string | null)[]>("INSERT INTO queue_digests(digest_id, project_id, task_id, task_key, cause, detail, state, created_at, episode_id) VALUES (?,?,?,?,?,?,'pending',?,?)")
      .run(id, projectId, named[0]!.taskId, named[0]!.key, cause, JSON.stringify(detail), at, episode.episode_id);
    bb.log.info(`queue reminder ${id} for ${detail.prefix}: cause=${cause} ready=${detail.heads.map((head) => head.key).join(",")} outcome=created`);
  })();
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();

/** One pass over the projects that repeat their reminders, then the delivery of what is owed. One pass at a time; failures are logged, never thrown. */
export function sweepIdleReminders(bb: BbPluginApi, store: TasksApiStore, nowMs: () => number = Date.now): Promise<void> {
  stores.set(bb, store);
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    for (const { project_id: projectId } of db.prepare<[], { project_id: string }>("SELECT project_id FROM queue_reminder_settings WHERE repeat=1").all()) {
      try { await advance(bb, store, projectId, nowMs()); } catch (error) { bb.log.warn(`Queue reminder of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
    await drainDigests(bb);
  }).catch((error: unknown) => bb.log.warn(`Queue reminder sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}

const hours = (ms: number) => Math.round(ms / 36_000) / 100;

/** The daily evidence of a project: hours a ready head waited with no work going on (the project once, and per queue), and the reminders sent. */
export function idleReport(db: Database, projectId: string, days: number) {
  const since = dayOf(Date.now() - (days - 1) * DAY_MS);
  const perDay = new Map<string, { day: string; idleReadyHours: number; reminders: number; headHours: Record<string, number> }>();
  const entry = (day: string) => perDay.get(day) ?? perDay.set(day, { day, idleReadyHours: 0, reminders: 0, headHours: {} }).get(day)!;
  for (const row of db.prepare<[string, string], { day: string; idle_ms: number; reminders: number }>("SELECT day, idle_ms, reminders FROM queue_idle_days WHERE project_id=? AND day>=?").all(projectId, since)) Object.assign(entry(row.day), { idleReadyHours: hours(row.idle_ms), reminders: row.reminders });
  for (const row of db.prepare<[string, string], { day: string; queue: string; head_ms: number }>("SELECT day, queue, head_ms FROM queue_idle_head_days WHERE project_id=? AND day>=? ORDER BY queue").all(projectId, since)) entry(row.day).headHours[row.queue === START_QUEUE ? "start" : row.queue] = hours(row.head_ms);
  const digests = db.prepare<[string], { created_at: string; cause: string; state: string; attempts: number; detail: string }>("SELECT created_at, cause, state, attempts, detail FROM queue_digests WHERE project_id=? ORDER BY created_at DESC LIMIT 20").all(projectId)
    .map((row) => ({ createdAt: row.created_at, cause: row.cause, state: row.state, attempts: row.attempts, ready: (JSON.parse(row.detail) as DigestDetail).heads.map((head) => head.key) }));
  return { days: [...perDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1)), digests };
}
