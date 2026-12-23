import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createUlid } from "../db/store";
import { cardComment, createOnceNotices, type NoticeRow } from "../notices/once";
import { pipelineRun } from "../pipeline/state";
import { managerOf } from "../queue/store";
import { errorMessage } from "../shared/errors";
import { taskPlanMarkdownLink } from "../shared/task-link";
import { firstReachable } from "../steer";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/*
 * Where an owner's decision on the plan version limit goes.
 *
 * The decision event is a `plan_iteration_notices` row (`routed` until every leg found its destination, then `planned`). Each leg is one
 * instruction for one role; the planner groups the legs by destination (a thread, or the card) and writes one durable delivery row per
 * destination, so a thread that serves two roles hears one message and each destination keeps its own receipt. The delivery rows are sent
 * with the shared once-notice machinery (claim before the write, marker search, backoff, card fallback).
 *
 *   answer   lead (the current attached lead)         other
 *   -------  ---------------------------------------  ------------------------------------------------
 *   allow    resume plan revision                      the distinct session whose save the hold refused: retry
 *   reduce   reduce the plan and resubmit              -
 *   split    pause plan work                           the project's manager: split the card
 *   close    stop work, the card was canceled          the project's manager: cancel and clean up
 *
 * Without a live lead its instruction goes to the manager, without either to the card. A changed answer withdraws the last instruction of
 * every recipient that got one and delivers the new answer by the same table.
 */

export type Kind = "allow" | "reduce" | "split" | "close";
export type Leg = { role: "lead" | "manager" | "saver"; kind: Kind };
type Cancel = Leg & { possibly: boolean };
type Payload = {
  legs: Leg[]; cancels: Cancel[]; versions: number | null; changed: boolean;
  /** Set to Oracle when the decision is Oracle's; the texts then name it instead of the owner. */
  by?: "Oracle";
  /** The lead and manager the destinations were chosen for; a write is withheld when either changed since. */
  lead: string | null; manager: string | null;
  /** A planning-pipeline card: the decision is written on the card only, and the next planning run acts on it. */
  pipeline?: true;
};
type Notice = {
  notice_id: string; hold_id: string; project_id: string; task_id: string; task_key: string; state: string;
  decision: "cut" | "split" | "grant" | "reduce" | "cancel" | null; question_revision: number | null; changed_answer: number;
  additional_versions: number | null; saver_thread: string | null; created_at: string; decider?: string;
};
type Delivery = NoticeRow & { delivery_id: string; notice_id: string; hold_id: string; revision: number; destination: string; payload: string };

const KIND = { cut: "allow", split: "split", reduce: "reduce", cancel: "close" } as const;
const isCard = (destination: string) => destination === "card" || destination.startsWith("card#");
const sameLeg = (a: Leg, b: Leg) => a.role === b.role && a.kind === b.kind;
const legKey = (leg: Leg) => `${leg.role}/${leg.kind}`;
/** Unwritten: nothing proves a write happened, so a later pass may choose another destination or retire the row. */
const unwritten = (state: string) => state === "pending" || state === "failed_on_card";
/** A message may be on its way: it is never resent, and a later decision withdraws it. */
const possiblyWritten = (state: string) => state === "sending" || state === "unknown" || state === "unknown_on_card";

const nowIso = () => new Date().toISOString();
export const currentLead = (db: Database, taskId: string): string | null =>
  db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0 ORDER BY attached_at DESC, id DESC LIMIT 1").get(taskId)?.thread_id ?? null;

type Reach = "live" | "absent" | "unknown";
/** How long one routing pass waits for a thread read before it plans the rest; the read then counts as not answered. */
export const routing = { reachMs: 5000, fastReachMs: 200 };
/** A thread that can take a message; "absent" is definitive (archived, deleted, missing), "unknown" a read that failed or is still pending. */
async function probe(bb: BbPluginApi, threadId: string | null, waitMs: number): Promise<Reach> {
  if (!threadId) return "absent";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = firstReachable(bb, [threadId], {}, true, false).then(found => (found === threadId ? "live" : "absent") as Reach, () => "unknown" as Reach);
    return await Promise.race([read, new Promise<Reach>(resolve => { timer = setTimeout(() => resolve("unknown"), waitMs); })]);
  } finally { clearTimeout(timer); }
}

// --- text ---------------------------------------------------------------------------------------------------------------------

const grantText = (versions: number | null) => versions === null ? "more plan versions" : `${versions} more plan ${versions === 1 ? "version" : "versions"}`;
const who = (by?: string) => by === "Oracle" ? "Oracle" : "The owner";
function instruction(leg: Leg, versions: number | null, by?: string): string {
  switch (legKey(leg)) {
    case "lead/allow": return `${who(by)} allowed ${grantText(versions)}. Resume revising the plan within that allowance.`;
    case "saver/allow": return `${who(by)} allowed ${grantText(versions)}. Your refused plan save can be retried: re-read the plan and save it again from its current version.`;
    case "lead/reduce": return `${who(by)} asked to reduce the plan to the minimum. Revise it that way and submit it for review.`;
    case "lead/split": return `${who(by)} chose to split the card, so it is paused: stop work on the plan.`;
    case "manager/split": return "Split the card and close the original after linking the smaller cards.";
    case "lead/close": return `${who(by)} decided not to do the card, and it was canceled. Stop work on it.`;
    case "manager/close": return `${who(by)} canceled the card without execution. Cancel the related work and clean up its sessions and worktrees.`;
    default: return "";
  }
}
function withdrawnText(leg: Leg): string {
  switch (legKey(leg)) {
    case "lead/allow": case "saver/allow": return "the permission to add plan versions";
    case "lead/split": return "the instruction to pause plan work";
    case "manager/split": return "the instruction to split the card";
    default: return "the earlier instruction";
  }
}

function pipelineText(kind: Kind, versions: number | null, by?: string): string {
  if (kind === "close") return `${who(by)} decided not to do the card, and it was canceled. Its planning ends.`;
  const next = kind === "allow" ? `allowed ${grantText(versions)}; a new planning run revises the plan` : kind === "reduce" ? "asked to reduce the plan to the minimum; a new planning run revises it" : "chose to split the card; a new planning run splits it";
  return `${who(by)} ${next}.`;
}

function deliveryText(taskKey: string, payload: Payload, destination: string): string {
  const cancels = [...new Set(payload.cancels.map(cancel => withdrawnText(cancel)))];
  const possibly = payload.cancels.some(cancel => cancel.possibly);
  const parts: string[] = [];
  if (cancels.length) {
    parts.push(`The previous decision is withdrawn: ${cancels.join("; ")} no longer applies.${possibly ? " That message may already have reached you; treat it as withdrawn." : ""}`);
  }
  parts.push(...[...new Set(payload.legs.map(leg => payload.pipeline ? pipelineText(leg.kind, payload.versions, payload.by) : instruction(leg, payload.versions, payload.by)))]);
  if (isCard(destination) && !payload.pipeline) parts.push("No live session could take this, so it is recorded here.");
  return `${taskKey} · plan iteration decision${payload.changed ? " changed" : ""}\n\n${parts.join("\n\n")}\n\nPlan: ${taskPlanMarkdownLink(taskKey)}`;
}

// --- history of what was told -------------------------------------------------------------------------------------------------

/** What each destination was last told and has not been told to forget, from the rows before `revision`. */
function outstanding(db: Database, holdId: string, revision: number): Map<string, { legs: Leg[]; possibly: boolean }> {
  const told = new Map<string, { legs: Leg[]; possibly: boolean }>();
  const legacy = db.prepare<[string, number], { decision: string; state: string; recipient: string | null }>(
    `SELECT decision,state,recipient FROM plan_iteration_notices
     WHERE hold_id=? AND state NOT IN ('routed','planned','superseded') AND decision IS NOT NULL AND COALESCE(question_revision,0)<? ORDER BY COALESCE(question_revision,0), rowid`).all(holdId, revision);
  for (const row of legacy) {
    // A row sent before the routed delivery existed was told to the manager; it is withdrawn there, never from today's roles.
    const leg: Leg | null = row.decision === "cut" ? { role: "lead", kind: "allow" } : row.decision === "split" ? { role: "manager", kind: "split" } : null;
    if (!leg) continue;
    if (row.state === "on_card") told.set("card", { legs: [leg], possibly: false });
    else if (row.recipient && (row.state === "sent" || possiblyWritten(row.state))) told.set(row.recipient, { legs: [leg], possibly: row.state !== "sent" });
  }
  const rows = db.prepare<[string, number], { destination: string; state: string; payload: string; card_published: number }>(
    "SELECT destination,state,payload,card_published FROM plan_iteration_deliveries WHERE hold_id=? AND revision<? ORDER BY revision, rowid").all(holdId, revision);
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as Payload;
    if (row.state === "sent" || row.state === "on_card" || possiblyWritten(row.state)) {
      const destination = row.state === "on_card" ? "card" : row.destination;
      if (payload.legs.length) told.set(destination, { legs: payload.legs, possibly: possiblyWritten(row.state) });
      else told.delete(destination);
    }
    // The card publication is its own fact: it stays when the thread receipt later turns out confirmed, and it exists for a retried row too.
    if (row.card_published) {
      if (payload.legs.length) told.set("card", { legs: payload.legs, possibly: false });
      else told.delete("card");
    }
  }
  return told;
}

// --- planning -----------------------------------------------------------------------------------------------------------------

const readNotice = (db: Database, noticeId: string) => db.prepare<[string], Notice>("SELECT * FROM plan_iteration_notices WHERE notice_id=?").get(noticeId);
const rowsOf = (db: Database, noticeId: string) => db.prepare<[string], Delivery>("SELECT * FROM plan_iteration_deliveries WHERE notice_id=? ORDER BY rowid").all(noticeId);
const taskLive = (db: Database, notice: Pick<Notice, "task_id" | "project_id">) =>
  db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=? AND archived_at IS NULL").get(notice.task_id)?.project_id === notice.project_id;

async function planNotice(bb: BbPluginApi, noticeId: string, waitMs = routing.reachMs): Promise<void> {
  const db = bb.storage.database();
  const notice = readNotice(db, noticeId);
  if (!notice || (notice.state !== "routed" && notice.state !== "planned") || notice.question_revision === null || !notice.decision) return;
  const revision = notice.question_revision;
  const retire = (state: string, why: string) => db.transaction(() => {
    db.prepare("UPDATE plan_iteration_deliveries SET state='canceled', next_at=NULL, last_error=? WHERE notice_id=? AND state IN ('pending','failed_on_card')").run(why, noticeId);
    db.prepare("UPDATE plan_iteration_notices SET state=? WHERE notice_id=?").run(state, noticeId);
  })();
  if (!taskLive(db, notice)) return retire("canceled", "The card was archived or moved");
  if (notice.decision === "cancel" && closeReopened(db, notice.task_id)) return retire("canceled", "The card was reopened");
  // A newer answer exists: nothing of this one that was not written is delivered, and nothing is withdrawn that was never told.
  if (db.prepare("SELECT 1 FROM plan_iteration_notices WHERE hold_id=? AND state IN ('routed','planned') AND question_revision>? LIMIT 1").get(notice.hold_id, revision)) return retire("superseded", "Superseded before delivery");
  // A decision answered before this route existed settles first; its recipient is whatever it already reached.
  if (db.prepare(`SELECT 1 FROM plan_iteration_notices WHERE hold_id=? AND notice_id<>? AND decision IS NOT NULL AND COALESCE(question_revision,0)<?
      AND state IN ('pending','failed_on_card','sending','unknown') LIMIT 1`).get(notice.hold_id, noticeId, revision)) return;
  const existing = rowsOf(db, noticeId);
  const due = (row: Delivery) => unwritten(row.state) && (!row.next_at || row.next_at <= nowIso());
  if (notice.state === "planned" && !existing.some(due)) return;

  const leadId = currentLead(db, notice.task_id), managerId = managerOf(db, notice.project_id);
  const kind = KIND[notice.decision as keyof typeof KIND];
  if (!kind) return;
  const saverId = kind === "allow" && notice.saver_thread && notice.saver_thread !== leadId ? notice.saver_thread : null;
  const [lead, manager, saver] = await Promise.all([probe(bb, leadId, waitMs), probe(bb, managerId, waitMs), saverId ? probe(bb, saverId, waitMs) : Promise.resolve<Reach>("absent")]);
  const legs: Leg[] = [{ role: "lead", kind }];
  if (kind === "split" || kind === "close") legs.push({ role: "manager", kind });
  if (saverId) legs.push({ role: "saver", kind });
  const pipeline = pipelineRun(db, notice.task_id) !== null;
  const destinationOf = (leg: Leg): string | "?" | null => {
    if (pipeline) return "card";
    if (leg.role === "saver") return saver === "live" ? saverId : saver === "absent" ? null : "?";
    if (leg.role === "manager") return manager === "live" ? managerId : manager === "absent" ? "card" : "?";
    if (lead === "live") return leadId;
    if (lead === "unknown") return "?";
    return manager === "live" ? managerId : manager === "absent" ? "card" : "?";
  };
  const groups = new Map<string, { legs: Leg[]; cancels: Cancel[] }>();
  const group = (destination: string) => groups.get(destination) ?? groups.set(destination, { legs: [], cancels: [] }).get(destination)!;
  const deferred: Leg[] = [];
  for (const leg of legs) {
    const destination = destinationOf(leg);
    if (destination === "?") deferred.push(leg);
    else if (destination) group(destination).legs.push(leg);
  }
  let complete = deferred.length === 0;
  if (notice.changed_answer) {
    for (const [destination, told] of outstanding(db, notice.hold_id, revision)) {
      const withdrawn = told.legs.map(leg => ({ ...leg, possibly: told.possibly }));
      if (isCard(destination) || groups.has(destination)) { group(isCard(destination) ? "card" : destination).cancels.push(...withdrawn); continue; }
      const reach = destination === leadId ? lead : destination === managerId ? manager : destination === saverId ? saver : await probe(bb, destination, waitMs);
      if (reach === "live") group(destination).cancels.push(...withdrawn);
      // A recipient that cannot be told any more still gets the withdrawal on the card.
      else if (reach === "absent") group("card").cancels.push(...withdrawn);
      else complete = false;
    }
  }

  db.transaction(() => {
    // The roles are read again after the awaits: a lead or manager changed meanwhile means this pass chose for old ones.
    if (currentLead(db, notice.task_id) !== leadId || managerOf(db, notice.project_id) !== managerId) return;
    const fresh = readNotice(db, noticeId);
    if (!fresh || (fresh.state !== "routed" && fresh.state !== "planned") || !taskLive(db, notice)) return;
    const rows = rowsOf(db, noticeId);
    const retained = rows.filter(row => !unwritten(row.state) && row.state !== "canceled");
    const covered = new Set(retained.flatMap(row => (JSON.parse(row.payload) as Payload).legs.map(legKey)));
    const kept = new Set<string>();
    // The lead's destination is written first, so it is also the first one sent.
    const rank = ([destination, wanted]: [string, { legs: Leg[] }]) => isCard(destination) ? 2 : wanted.legs.some(leg => leg.role === "lead") ? 0 : 1;
    const ordered = [...groups].sort((a, b) => rank(a) - rank(b));
    const at = notice.created_at;
    for (const [destination, wanted] of ordered) {
      const mine = wanted.legs.filter(leg => !covered.has(legKey(leg)));
      const alreadyTold = retained.some(row => row.destination === destination || (isCard(destination) && row.state === "on_card"));
      const cancels = alreadyTold ? [] : wanted.cancels;
      if (!mine.length && !cancels.length) continue;
      const payload: Payload = { legs: mine, cancels, versions: notice.additional_versions, changed: notice.changed_answer === 1, lead: leadId, manager: managerId, ...(notice.decider === "oracle" ? { by: "Oracle" as const } : {}), ...(pipeline ? { pipeline: true as const } : {}) };
      const json = JSON.stringify(payload);
      if (isCard(destination)) {
        const slot = rows.filter(row => isCard(row.destination)).length;
        const target = slot === 0 ? "card" : `card#${slot + 1}`;
        const id = createUlid();
        db.prepare(`INSERT INTO plan_iteration_deliveries (delivery_id,notice_id,hold_id,project_id,task_id,task_key,revision,destination,payload,state,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,'on_card',?)`).run(id, noticeId, notice.hold_id, notice.project_id, notice.task_id, notice.task_key, revision, target, json, at);
        cardComment(db, notice.task_id, deliveryText(notice.task_key, payload, target), nowIso());
        kept.add(target);
        continue;
      }
      const row = rows.find(candidate => candidate.destination === destination && unwritten(candidate.state));
      if (row) {
        db.prepare("UPDATE plan_iteration_deliveries SET payload=? WHERE delivery_id=?").run(json, row.delivery_id);
        kept.add(row.destination);
      } else {
        // A destination that already holds a written message gets what is still owed as a message of its own.
        const variant = rows.filter(candidate => candidate.destination === destination).length;
        db.prepare(`INSERT INTO plan_iteration_deliveries (delivery_id,notice_id,hold_id,project_id,task_id,task_key,revision,destination,payload,recipient,created_at,variant)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(createUlid(), noticeId, notice.hold_id, notice.project_id, notice.task_id, notice.task_key, revision, destination, json, destination, at, variant);
        kept.add(destination);
      }
    }
    // An unwritten row for a destination this pass no longer chooses is retired, unless a leg it carries is still unresolved.
    for (const row of rows) {
      if (!unwritten(row.state) || kept.has(row.destination)) continue;
      const carried = (JSON.parse(row.payload) as Payload).legs;
      if (deferred.some(leg => carried.some(other => sameLeg(leg, other)))) continue;
      db.prepare("UPDATE plan_iteration_deliveries SET state='canceled', next_at=NULL, last_error='Rerouted before delivery' WHERE delivery_id=?").run(row.delivery_id);
    }
    // Two passes can plan one decision at once (the quick one and the full one): a complete plan is never taken back by an incomplete one.
    if (complete) db.prepare("UPDATE plan_iteration_notices SET state='planned' WHERE notice_id=? AND state='routed'").run(noticeId);
  })();
}

/** Routes every decision that still owes a destination. A failure is logged and never stops the other decisions. */
async function planIterationNotices(bb: BbPluginApi, waitMs: number): Promise<void> {
  const db = bb.storage.database();
  const ids = db.prepare<[], { notice_id: string }>("SELECT notice_id FROM plan_iteration_notices WHERE state IN ('routed','planned') ORDER BY created_at, notice_id").all();
  for (const { notice_id } of ids) {
    try { await planNotice(bb, notice_id, waitMs); } catch (error) { bb.log.warn(`Plan iteration routing ${notice_id} failed: ${errorMessage(error)}`); }
  }
}

// --- delivery -----------------------------------------------------------------------------------------------------------------

/** A Close notice's first attempt to the lead is bounded and held apart from the other deliveries. */
type Gate = { lead: string; taskId: string; closureId: string; linkId: string | null; deadlineAt: number; expired: boolean; writing: boolean };
const gates = new Map<string, Gate>();
const gated = (row: Delivery) => { const gate = gates.get(row.notice_id); return gate && gate.lead === row.destination ? gate : undefined; };

const newerDecision = (db: Database, row: Pick<Delivery, "hold_id" | "revision">) =>
  Boolean(db.prepare("SELECT 1 FROM plan_iteration_notices WHERE hold_id=? AND state IN ('routed','planned','superseded') AND question_revision>? LIMIT 1").get(row.hold_id, row.revision));

/** The card was reopened after its latest closure: a Close instruction no longer holds. */
const closeReopened = (db: Database, taskId: string) =>
  Boolean(db.prepare<[string], { reopened_at: string | null }>("SELECT reopened_at FROM task_closures WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(taskId)?.reopened_at);
/** The reservation still names the closure it was made for, not reopened, and the lead link it was made for. */
const gateCurrent = (db: Database, gate: Gate) => {
  const latest = db.prepare<[string], { id: string; reopened_at: string | null }>("SELECT id, reopened_at FROM task_closures WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(gate.taskId);
  return latest?.id === gate.closureId && !latest.reopened_at && gate.linkId !== null &&
    Boolean(db.prepare("SELECT 1 FROM task_threads WHERE id=? AND task_id=? AND thread_id=? AND role='lead' AND historical_lead=0").get(gate.linkId, gate.taskId, gate.lead));
};

const deliveryStale = (db: Database, row: Delivery) => {
  const current = db.prepare<[string], { state: string; decision: string | null }>(
    "SELECT d.state, n.decision FROM plan_iteration_deliveries d JOIN plan_iteration_notices n ON n.notice_id=d.notice_id WHERE d.delivery_id=?").get(row.delivery_id);
  if (!current || current.state === "canceled") return true;
  if (!taskLive(db, row)) return true;
  // A Close that was not written is moot once the card was reopened, whoever retries it.
  if (current.decision === "cancel" && closeReopened(db, row.task_id)) return true;
  // A newer answer makes an unwritten older one moot.
  return Boolean(db.prepare("SELECT 1 FROM plan_iteration_notices WHERE hold_id=? AND state IN ('routed','planned') AND question_revision>? LIMIT 1").get(row.hold_id, row.revision));
};

function deliveryConfig(select: (row: Delivery) => boolean) {
  return createOnceNotices<Delivery>({
    table: "plan_iteration_deliveries", key: "delivery_id", order: "created_at", label: "Plan iteration decision", direct: true, select,
    marker: row => `<!-- work-board-plan-iteration:${row.delivery_id} -->`,
    stale: deliveryStale,
    async ready(bb, row) {
      const db = bb.storage.database();
      // One thread hears the decisions in order: an earlier message to it that may be on its way settles first. Other destinations never wait.
      if (db.prepare(`SELECT 1 FROM plan_iteration_deliveries WHERE hold_id=? AND destination=? AND revision<? AND state IN ('pending','failed_on_card','sending','unknown') LIMIT 1`)
        .get(row.hold_id, row.destination, row.revision)) return undefined;
      if (row.recipient && db.prepare(`SELECT 1 FROM plan_iteration_notices WHERE hold_id=? AND recipient=? AND decision IS NOT NULL AND COALESCE(question_revision,0)<?
          AND state IN ('pending','failed_on_card','sending','unknown') LIMIT 1`).get(row.hold_id, row.recipient, row.revision)) return undefined;
      const gate = gated(row);
      return () => {
        const payload = JSON.parse(row.payload) as Payload;
        // The destination was chosen for these roles; either changed since, so the planner chooses again.
        if (currentLead(db, row.task_id) !== payload.lead || managerOf(db, row.project_id) !== payload.manager) return false;
        return !gate || (!gate.expired && Date.now() <= gate.deadlineAt && gateCurrent(db, gate));
      };
    },
    // Called right before the write: from here a time-out no longer proves that nothing was written.
    onWrite(row) { const gate = gated(row); if (gate) gate.writing = true; },
    // A later decision exists: whatever is published for this one now (an unconfirmed message surfaced after an hour) reads as withdrawn, so a stale instruction never follows the newer one.
    text(db, row) {
      const payload = JSON.parse(row.payload) as Payload;
      if (payload.legs.length && newerDecision(db, row)) {
        const replaced = [...new Set(payload.legs.map(leg => withdrawnText(leg)))].join("; ");
        return `${row.task_key} · plan iteration decision (replaced)\n\nA later owner decision replaced this one: ${replaced} no longer applies.\n\nPlan: ${taskPlanMarkdownLink(row.task_key)}`;
      }
      return deliveryText(row.task_key, payload, row.destination);
    },
    onCard(db, row) {
      // A surfaced instruction is on the card for good; a surfaced "replaced" line is not an instruction.
      if (!newerDecision(db, row)) db.prepare("UPDATE plan_iteration_deliveries SET card_published=1 WHERE delivery_id=?").run(row.delivery_id);
    },
    // The planner chooses again: the recipient was reachable when the destination was chosen and is not any more.
    unreachable(db, row) {
      db.transaction(() => {
        db.prepare("UPDATE plan_iteration_deliveries SET state='canceled', next_at=NULL, last_error='Recipient no longer available' WHERE delivery_id=? AND state IN ('pending','failed_on_card')").run(row.delivery_id);
        db.prepare("UPDATE plan_iteration_notices SET state='routed' WHERE notice_id=? AND state='planned'").run(row.notice_id);
      })();
      return true;
    },
  });
}

const drainDeliveries = deliveryConfig(row => !gated(row));
const drainGated = deliveryConfig(row => Boolean(gated(row)));

type LegacyNotice = NoticeRow & {
  notice_id: string; hold_id: string; decision: "cut" | "split" | "grant" | "reduce" | "cancel";
  question_revision: number | null; changed_answer: number; additional_versions: number | null;
};
/**
 * Decisions answered before the routed delivery existed: a pending row still goes to the project's manager as before and settles there.
 * New answers are `routed` and never reach this drain.
 */
const drainLegacy = createOnceNotices<LegacyNotice>({
  table: "plan_iteration_notices", key: "notice_id", order: "created_at", label: "Plan iteration decision", managerOnly: true,
  marker: row => `<!-- work-board-plan-iteration:${row.notice_id} -->`,
  stale: (db, row) => db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=? AND archived_at IS NULL").get(row.task_id)?.project_id !== row.project_id,
  async ready(bb, row, recipient) {
    const db = bb.storage.database();
    if (row.changed_answer && db.prepare(`SELECT 1 FROM plan_iteration_notices
        WHERE hold_id=? AND COALESCE(question_revision,0)<? AND state IN ('pending','failed_on_card','sending','unknown') LIMIT 1`)
      .get(row.hold_id, row.question_revision)) return undefined;
    return recipient ? () => managerOf(db, row.project_id) === recipient : null;
  },
  text(_db, row) {
    const grant = grantText(row.additional_versions);
    const split = "Split the card and close the original after linking the smaller cards.";
    const by = (row as { decider?: string }).decider === "oracle" ? "Oracle" : "The owner";
    const decision = row.decision === "reduce" ? `${by} asked the lead to reduce the plan to the minimum.` : row.decision === "cancel" ? `${by} canceled the card without execution.` : row.decision === "split" ? (row.changed_answer ? `${split} The grant from the previous answer was withdrawn.` : split) :
      `${by} allowed ${grant}.`;
    return `${row.task_key} · plan iteration decision${row.changed_answer ? " changed" : ""}\n\n${decision}\n\nPlan: ${taskPlanMarkdownLink(row.task_key)}`;
  },
});

/** Routes the decisions that were answered and sends what the delivery table owes; one call can finish it all. */
export async function drainIterationNotices(bb: BbPluginApi): Promise<void> {
  const db = () => bb.storage.database();
  const open = () => Boolean(db().prepare("SELECT 1 FROM plan_iteration_notices WHERE state='routed' LIMIT 1").get());
  // What is known at once is sent first; a decision still waiting for a slow read is planned again with the full wait, so it never holds the rest up.
  // A decision answered before this route existed settles first, so a newer answer can be routed in the same pass.
  const stages: Array<(bb: BbPluginApi) => Promise<void> | void> = [
    drainLegacy, (b) => planIterationNotices(b, routing.fastReachMs), drainDeliveries,
    async (b) => { if (open()) { await planIterationNotices(b, routing.reachMs); await drainDeliveries(b); } },
  ];
  for (const stage of stages) {
    try { await stage(bb); } catch (error) {
      // A plugin that was reloaded while a pass ran cannot use its handles any more; the next instance drains what is owed.
      try { bb.log.warn(`Plan iteration notices stopped: ${errorMessage(error)}`); } catch { /* the handle is stale */ }
      return;
    }
  }
}

// --- the lead's Close notice, ahead of its archive ---------------------------------------------------------------------------

export type CloseOutcome = "accepted" | "not-written" | "uncertain" | "none";
export interface CloseNotice { noticeId: string; lead: string; taskId: string }

/** Cards whose Close answer was just committed: an ordinary close of any other card never reads the decision tables. */
const closeExpected = new Set<string>();
export const expectCloseNotice = (taskId: string) => { closeExpected.add(taskId); };

/** The decision notice that still owes the lead of this card a Close instruction, or null. */
export function pendingCloseNotice(db: Database, taskId: string): CloseNotice | null {
  if (!closeExpected.delete(taskId)) return null;
  const lead = currentLead(db, taskId);
  if (!lead) return null;
  const row = db.prepare<[string], { notice_id: string }>(
    "SELECT notice_id FROM plan_iteration_notices WHERE task_id=? AND decision='cancel' AND state IN ('routed','planned') ORDER BY created_at DESC LIMIT 1").get(taskId);
  if (!row) return null;
  const sent = db.prepare<[string, string], { state: string }>("SELECT state FROM plan_iteration_deliveries WHERE notice_id=? AND destination=?").get(row.notice_id, lead);
  return sent && sent.state !== "pending" && sent.state !== "failed_on_card" ? null : { noticeId: row.notice_id, lead, taskId };
}

export interface CloseReservation {
  /** Milliseconds left of the single deadline that started at the reservation. */
  remainingMs(): number;
  /** Plans the decision and makes the one first attempt to the lead; resolves by the deadline at the latest. */
  run(): Promise<{ outcome: CloseOutcome; marker?: string }>;
  /** Gives the reservation up without writing anything (a read before the attempt failed or ran out of time). */
  cancel(): void;
}

/**
 * Reserves the lead's Close notice: from this synchronous call on only the reserved attempt may write to the lead, and the deadline for
 * that write started now, before any host read. Later attempts, and the manager's copy, go through the ordinary drain with the roles as
 * they are then. A write that has started is never repeated: it ends as uncertain and the receipt path settles it.
 */
export function reserveCloseNotice(bb: BbPluginApi, notice: CloseNotice, deadlineMs: number, binding: { closureId: string; linkId: string | null }): CloseReservation {
  const db = bb.storage.database();
  const gate: Gate = { lead: notice.lead, taskId: notice.taskId, closureId: binding.closureId, linkId: binding.linkId, deadlineAt: Date.now() + deadlineMs, expired: false, writing: false };
  gates.set(notice.noticeId, gate);
  let work: Promise<void> | undefined;
  const release = () => {
    gate.expired = true;
    // The gate is released once the attempt itself is over, so no row is sent by two drains.
    const drop = () => { if (gates.get(notice.noticeId) === gate) gates.delete(notice.noticeId); };
    if (work) void work.finally(drop); else drop();
  };
  return {
    remainingMs: () => Math.max(0, gate.deadlineAt - Date.now()),
    cancel: release,
    async run() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      work = (async () => {
        // A first quick pass plans what is already known, so the manager's copy and the other destinations do not wait for a slow read of the lead.
        await planNotice(bb, notice.noticeId, routing.fastReachMs);
        void drainIterationNotices(bb);
        await planNotice(bb, notice.noticeId, Math.max(routing.fastReachMs, gate.deadlineAt - Date.now()));
        await drainGated(bb);
      })().catch(error => bb.log.warn(`Close notice to the lead failed: ${errorMessage(error)}`));
      try {
        await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, gate.deadlineAt - Date.now())); })]);
      } finally { clearTimeout(timer); release(); }
      const row = db.prepare<[string, string], Delivery>("SELECT * FROM plan_iteration_deliveries WHERE notice_id=? AND destination=? ORDER BY variant LIMIT 1").get(notice.noticeId, notice.lead);
      if (!row) return { outcome: "none" as const };
      const marker = `<!-- work-board-plan-iteration:${row.delivery_id} -->`;
      if (row.state === "sent") return { outcome: "accepted" as const, marker };
      // A claimed row whose write never started (the latch is set right before the write) is a preflight the expired guard will withhold: nothing is written.
      if (row.state === "sending") return { outcome: gate.writing ? "uncertain" as const : "not-written" as const, marker };
      if (row.state === "unknown" || row.state === "unknown_on_card") return { outcome: "uncertain" as const, marker };
      if (gate.writing && row.state === "pending") return { outcome: "uncertain" as const, marker };
      return { outcome: "not-written" as const, marker };
    },
  };
}

export const closeNoticeHooks = (bb: BbPluginApi) => ({
  pending: (taskId: string) => pendingCloseNotice(bb.storage.database(), taskId),
  reserve: (notice: CloseNotice, deadlineMs: number, binding: { closureId: string; linkId: string | null }) => reserveCloseNotice(bb, notice, deadlineMs, binding),
});
export type CloseNoticeHooks = ReturnType<typeof closeNoticeHooks>;
