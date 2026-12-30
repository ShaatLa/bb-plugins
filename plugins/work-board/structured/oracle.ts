import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskQuestion } from "../shared/contract";
import { OPEN_QUESTION_SQL } from "../shared/questions";
import { isSideChatShapedThread } from "../shared/side-chat";
import { closedSql } from "../db/status-sql";
import { historyLimits, isDefiniteSendFailure } from "../steer";
import { callTierStart, reasonCodeOf } from "../schedule/policy";
import { deliveredTexts } from "../shared/delivered-texts";
import { errorMessage } from "../shared/errors";
import { ORACLE_NAMES, type OracleAudience, type OracleSessionType } from "../shared/oracle";
import { ORACLE_ANSWER_INSTRUCTIONS, ORACLE_OPINION_INSTRUCTIONS, ORACLE_CHECK_OPINION_INSTRUCTIONS, ORACLE_ANSWER_TOOL, ORACLE_PREFIX } from "./oracle-batch";
import { packageOracleCopy } from "./oracle-queue";
import { uiOracleText } from "./oracle-ui-message";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type OracleMode = "test" | "autonomous";
/** `bb_project_id` is null only for a per-card type with no project chosen; `thread_id` is empty while the card's session is not started. */
type Binding = { audience: OracleAudience; bb_project_id: string | null; thread_id: string; mode: OracleMode; generation: number; session_type: OracleSessionType; card_tier: string; card_reasoning: string };
/** The exact routed revision a decision was handed to Oracle as: what every later write is fenced on. */
export type OracleRouteRef = { questionId: string; revision: number; generation: number };
export type OracleSnapshot = { trackerId: string; taskId: string; questionId: string; binding: Binding; text: string; route?: OracleRouteRef; opinionRequest?: OpinionRequest };
export type RouteRow = {
  question_id: string; task_id: string; tracker_id: string; bb_project_id: string; thread_id: string; generation: number;
  audience: OracleAudience; revision: number; state: "pending" | "assigned" | "answered" | "released"; delivery: "queued" | "in_flight" | "accepted"; answered_revision: number | null; reason: string | null;
};

/** An explicit request is process-local and fenced to one question revision. */
export type OpinionRequest = { questionId: string; taskId: string; trackerId: string; projectId: string | null; revision: number; state: "pending" | "completed" | "failed"; reason?: string; threadId?: string; afterSeq?: number; accepted?: boolean };
const requests = new WeakMap<BbPluginApi, Map<string, OpinionRequest>>();
const requestMap = (bb: BbPluginApi) => {
  let map = requests.get(bb);
  if (!map) requests.set(bb, map = new Map());
  return map;
};
export const opinionRequest = (bb: BbPluginApi, id: string, revision: number) => {
  const request = requestMap(bb).get(id);
  return request?.revision === revision ? request : undefined;
};
export function beginOpinionRequest(bb: BbPluginApi, snapshot: OracleSnapshot, revision: number): void {
  const current = opinionRequest(bb, snapshot.questionId, revision);
  if (current && current.state !== "failed") return;
  const request: OpinionRequest = { questionId: snapshot.questionId, taskId: snapshot.taskId, trackerId: snapshot.trackerId, projectId: snapshot.binding.bb_project_id, revision, state: "pending" };
  requestMap(bb).set(snapshot.questionId, request);
  refreshOpinion(bb, request);
  dispatchOracle(bb, { ...snapshot, opinionRequest: request });
}
function refreshOpinion(bb: BbPluginApi, request: OpinionRequest): void {
  bb.realtime.publish("tasks:changed", { taskId: request.taskId, projectId: request.trackerId });
}
function currentRequest(bb: BbPluginApi, request: OpinionRequest): boolean {
  if (requestMap(bb).get(request.questionId) !== request || request.state !== "pending") return false;
  const row = bb.storage.database().prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(request.questionId);
  if (!row) return false;
  const question = JSON.parse(row.payload) as TaskQuestion;
  const states = [...question.history, question];
  let at = states.length - 1;
  while (at > 0 && (states[at]!.selectedOptionIds.length > 0 || states[at]!.answerText)) at--;
  return !question.withdrawnAt && !question.supersededBy && states[at]!.revision === request.revision;
}
function failOpinion(bb: BbPluginApi, request: OpinionRequest | undefined, reason: string): void {
  if (!request || !currentRequest(bb, request)) return;
  request.state = "failed"; request.reason = reason; refreshOpinion(bb, request);
}
export function completeOpinion(bb: BbPluginApi, questionId: string, revision: number): void {
  const request = opinionRequest(bb, questionId, revision);
  if (request && request.state === "pending") { request.state = "completed"; refreshOpinion(bb, request); }
}

const chains = new Map<string, Promise<void>>();
const running = new Set<string>();
export { ORACLE_PREFIX };
export { ORACLE_ANSWER_INSTRUCTIONS, ORACLE_ANSWER_TOOL };
/** A refusal of an Oracle write; the message is what the session reads, and it never names the binding. */
export class OracleRefusal extends Error {}
/** The host-attested caller of the answer tool and the card it names. */
export type OracleCaller = { threadId: string; projectId: string; cardId: string };
export { isReservedOracleName, ORACLE_ANSWER_SOURCE_LINE, ORACLE_AUTHOR, ORACLE_BINDINGS, oracleAnswerProven, oracleHeldIds, oracleHoldsFor, oracleView } from "../db/oracle-routes";
import { insertOracleHistory, mockupSource, openOracleHistoryThreads, ORACLE_BINDINGS, settleOracleHistory, uiMark, type OracleHostTimes } from "../db/oracle-routes";

/**
 * Per-plugin hooks the structured store registers: a return to the owner refreshes its counts, label and attention, and a session whose
 * start ended after its card closed is handed to that closure.
 */
type Hooks = { refresh(taskId: string): void; lateOracle(closureId: string, threadId: string): Promise<void> };
const hooks = new WeakMap<BbPluginApi, Hooks>();
export const bindOracleHooks = (bb: BbPluginApi, bound: Hooks) => { hooks.set(bb, bound); };
/** Refreshes a card's counts, label and attention after its routing changed without a new question revision. */
export const refreshOracleCard = (bb: BbPluginApi, taskId: string) => { hooks.get(bb)?.refresh(taskId); };

const nowIso = () => new Date().toISOString();

/** The saved revision as the wire text of its Oracle; shared by the first send and a recovery send. */
function textOf(db: Database, audience: OracleAudience, card: { id: string; title: string; key: string }, question: TaskQuestion, mode: OracleMode): string {
  return audience === "ui" ? uiOracleText(db, card, question, mode) : wireText(card, question, mode);
}

/** The decision Oracle's message of one decision. */
function wireText(card: { id: string; title: string; key: string }, question: TaskQuestion, mode: OracleMode, checkOpinion = false): string {
  return ORACLE_PREFIX + JSON.stringify({ cardId: card.id, cardKey: card.key, cardTitle: card.title, questionId: question.id, revision: question.revision, askedByThread: question.askedByThread ?? null, mode, prompt: question.prompt, steps: question.steps, selectionMode: question.mode, allowOther: question.allowOther, options: question.options.map(o => ({ id: o.id, label: o.label, recommended: o.recommended ?? false })), answerInstructions: mode === "autonomous" ? ORACLE_ANSWER_INSTRUCTIONS : checkOpinion ? ORACLE_CHECK_OPINION_INSTRUCTIONS : ORACLE_OPINION_INSTRUCTIONS });
}

/**
 * Called inside the question's own write, after the revision is saved. A question marked for the UI Oracle that has a mockup goes to it
 * alone while it is turned on; any other decision goes to the decision Oracle. In test mode it only builds the copy; in autonomous mode it also
 * assigns the route in the same transaction, so a reader sees the question held by Oracle from the first commit.
 */
export function captureOracle(db: Database, question: TaskQuestion, opinion = false): OracleSnapshot | undefined {
  try {
  if (question.answeredBy || question.withdrawnAt || question.supersededBy) return;
  const card = db.prepare<[string], { id: string; title: string; trackerId: string; key: string; archived: number; closed?: number }>(
    `SELECT t.id, t.title, t.project_id AS trackerId, p.prefix || '-' || t.number AS key, CASE WHEN t.archived_at IS NULL THEN 0 ELSE 1 END AS archived, ${closedSql("t", "p")} AS closed FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?`
  ).get(question.taskId);
  if (!card) return;
  const bound = db.prepare<[string, string], Binding>(`SELECT * FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience=?`);
  const mark = uiMark(db, question.id, question.revision);
  const ui = mark?.mockup ? bound.get(card.id, "ui") : undefined;
  if (opinion ? question.kind !== "check" || !!mark?.mockup || !!question.spec : !ui && question.kind !== "decision") return;
  const binding = ui ?? bound.get(card.id, "decision");
  // The permanent type with no session stays silent. A per-card type with no project goes on: its dispatch says why nothing starts.
  if (!binding || (binding.session_type === "permanent" && !binding.thread_id)) return;
  // A removed mockup leaves nothing to look at: the owner answers.
  if (ui && !mockupSource(db, card.id, mark!.mockup!)) return;
  const { audience } = binding;
  const snapshot = { trackerId: card.trackerId, taskId: card.id, questionId: question.id, binding };
  if (opinion) {
    if (card.archived === 1 || card.closed) return;
    return { ...snapshot, text: wireText(card, question, "test", true) };
  }
  if (binding.mode === "autonomous") {
    // A closed or archived card is never routed: the owner decides there.
    const refused = card.archived === 1 || Boolean(card.closed) || Boolean(question.spec);
    if (refused) { releaseQuestionRoutes(db, question.id, "not_routable"); return; }
    // Without a project there is no route to write: the question stays with the owner.
    if (!binding.bb_project_id) return { ...snapshot, text: textOf(db, audience, card, question, "autonomous") };
    const generation = binding.generation;
    db.prepare(`INSERT INTO oracle_routes (question_id, task_id, tracker_id, bb_project_id, thread_id, generation, revision, state, delivery, answered_revision, reason, updated_at, audience)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'queued', NULL, NULL, ?, ?)
      ON CONFLICT(question_id) DO UPDATE SET task_id=excluded.task_id, tracker_id=excluded.tracker_id, bb_project_id=excluded.bb_project_id, thread_id=excluded.thread_id,
        generation=excluded.generation, revision=excluded.revision, state='pending', delivery='queued', answered_revision=NULL, reason=NULL, updated_at=excluded.updated_at, audience=excluded.audience`)
      .run(question.id, card.id, card.trackerId, binding.bb_project_id, binding.thread_id, generation, question.revision, nowIso(), audience);
    return { ...snapshot, text: textOf(db, audience, card, question, "autonomous"), route: { questionId: question.id, revision: question.revision, generation } };
  }
  // A per-card session is never started or bound on an already-closed or archived card in test mode either.
  if (binding.session_type === "card" && (card.archived === 1 || Boolean(card.closed))) return;
  return { ...snapshot, text: textOf(db, audience, card, question, "test") };
  } catch { console.warn(`oracle_capture_failed question=${question.id}`); return undefined; }
}

/** Ends Oracle's authority over a question for good; a later revision is assigned again from scratch. */
export function releaseQuestionRoutes(db: Database, questionId: string, reason: string): void {
  db.prepare("UPDATE oracle_routes SET state='released', reason=?, updated_at=? WHERE question_id=? AND state<>'released'").run(reason, nowIso(), questionId);
}

/** Open only while the card is open too: a route over a closed card is never live, at assignment, at the send boundary or for an answer. */
const LIVE = `SELECT r.* FROM oracle_routes r
  JOIN ${ORACLE_BINDINGS} s ON s.task_id=r.task_id AND s.tracker_id=r.tracker_id AND s.audience=r.audience AND s.thread_id=r.thread_id AND s.bb_project_id=r.bb_project_id AND s.mode='autonomous' AND s.generation=r.generation
  JOIN task_questions q ON q.id=r.question_id
  JOIN tasks t ON t.id=q.task_id AND t.project_id=r.tracker_id AND t.archived_at IS NULL
  JOIN projects pr ON pr.id=t.project_id AND NOT ${closedSql("t", "pr")}
  WHERE r.question_id=? AND r.revision=? AND r.generation=? AND json_extract(q.payload,'$.revision')=r.revision`;
/** The route row only while it is still the live assignment of the exact open revision: binding, mode, generation, card and question all agree. */
export function liveRoute(db: Database, ref: OracleRouteRef, states: readonly RouteRow["state"][] = ["pending", "assigned"]): RouteRow | undefined {
  const row = db.prepare<[string, number, number], RouteRow>(`${LIVE} AND ${OPEN_QUESTION_SQL}`).get(ref.questionId, ref.revision, ref.generation);
  return row && states.includes(row.state) ? row : undefined;
}
/** The same agreement for an answered route: the question is not open, its answer is Oracle's, and nothing in between broke the assignment. */
export function answeredRoute(db: Database, ref: OracleRouteRef): RouteRow | undefined {
  const row = db.prepare<[string, number, number], RouteRow>(LIVE).get(ref.questionId, ref.revision, ref.generation);
  return row?.state === "answered" ? row : undefined;
}

/** A return to the owner of exactly this routed revision: only an unchanged live route can make it, inside one write. */
export function returnToOwner(bb: BbPluginApi, ref: OracleRouteRef, reason: string): boolean {
  const db = bb.storage.database();
  let taskId: string | undefined;
  const moved = db.transaction(() => {
    const row = liveRoute(db, ref);
    if (!row) return false;
    const changed = db.prepare("UPDATE oracle_routes SET state='released', reason=?, updated_at=? WHERE question_id=? AND revision=? AND generation=? AND state IN ('pending','assigned')").run(reason, nowIso(), ref.questionId, ref.revision, ref.generation).changes === 1;
    if (changed) { taskId = row.task_id; hooks.get(bb)?.refresh(row.task_id); }
    return changed;
  })();
  if (moved && taskId) {
    bb.log.info(`oracle_returned_to_owner question=${ref.questionId} revision=${ref.revision} reason=${reason}`);
    const task = db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=?").get(taskId);
    if (task) { bb.realtime.publish("tasks:changed", { taskId, projectId: task.project_id }); bb.realtime.publish("comments:changed", { taskId }); }
  }
  return moved;
}

type Evidence = { kind: "usable" } | { kind: "absent"; reason: string; thread?: OracleHostTimes & { id: string } } | { kind: "inconclusive"; reason: string };
/** What one host read proves about the assigned thread; only a definitive read of the host is evidence, anything else is inconclusive. */
export function evidenceOf(read: { thread: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>> } | { error: unknown }, route: { thread_id: string; bb_project_id: string }): Evidence {
  if ("error" in read) {
    const error = read.error;
    return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found"
      ? { kind: "absent", reason: "not_found" } : { kind: "inconclusive", reason: "lookup_unavailable" };
  }
  const thread = read.thread;
  if (!thread || thread.id !== route.thread_id) return { kind: "inconclusive", reason: "lookup_mismatch" };
  if (thread.deletedAt != null) return { kind: "absent", reason: "deleted", thread };
  if (thread.archivedAt != null) return { kind: "absent", reason: "archived", thread };
  if (thread.projectId !== route.bb_project_id) return { kind: "absent", reason: "wrong_project" };
  if (isSideChatShapedThread(thread)) return { kind: "absent", reason: "wrong_target" };
  if (thread.status === "stopping") return { kind: "inconclusive", reason: "stopping" };
  return { kind: "usable" };
}

/** Returns a revision whose session a read proved unusable; a session proved gone is also forgotten. */
function dropRoute(bb: BbPluginApi, ref: OracleRouteRef, threadId: string, absent: Extract<Evidence, { kind: "absent" }>): void {
  returnToOwner(bb, ref, `thread_${absent.reason}`);
  if (GONE.includes(absent.reason)) onThreadGone(bb, absent.thread ?? { id: threadId }, absent.reason);
}

async function readThread(bb: BbPluginApi, threadId: string) {
  try { return { thread: await bb.sdk.threads.get({ threadId }) }; } catch (error) { return { error }; }
}

/** Records the host's acceptance of exactly this revision, whether it went as its own message or inside a queued one; a released route is never revived. */
function settleAccepted(bb: BbPluginApi, ref: OracleRouteRef): void {
  const db = () => bb.storage.database();
  const accepted = db().transaction(() => {
    const changed = db().prepare(`UPDATE oracle_routes SET state=CASE WHEN state='pending' THEN 'assigned' ELSE state END, delivery='accepted', updated_at=?
      WHERE question_id=? AND revision=? AND generation=? AND delivery='in_flight' AND state IN ('pending','answered')`).run(nowIso(), ref.questionId, ref.revision, ref.generation).changes === 1;
    return changed;
  })();
  if (accepted) {
    const task = db().prepare<[string], { task_id: string; project_id: string }>("SELECT t.id AS task_id, t.project_id FROM task_questions q JOIN tasks t ON t.id=q.task_id WHERE q.id=?").get(ref.questionId);
    if (task) bb.realtime.publish("tasks:changed", { taskId: task.task_id, projectId: task.project_id });
  }
}

/** Recorded before the host call, so a woken Oracle can reply before the host acknowledges: the send is authorized and in flight. */
function claimInFlight(bb: BbPluginApi, ref: OracleRouteRef, threadId: string): boolean {
  const db = () => bb.storage.database();
  return db().transaction(() => {
    const live = liveRoute(db(), ref);
    if (!live || live.state !== "pending" || live.delivery !== "queued" || live.thread_id !== threadId) return false;
    return db().prepare("UPDATE oracle_routes SET delivery='in_flight', updated_at=? WHERE question_id=? AND revision=? AND generation=? AND state='pending' AND delivery='queued'").run(nowIso(), ref.questionId, ref.revision, ref.generation).changes === 1;
  })();
}

/** Sends one autonomous revision, independently of every other copy: no shared per-thread chain, so a stalled read or send blocks nothing else. */
async function dispatchAutonomous(bb: BbPluginApi, snapshot: OracleSnapshot): Promise<void> {
  const ref = snapshot.route!;
  const { binding, trackerId, text } = snapshot;
  const key = `${ref.questionId}:${ref.revision}:${ref.generation}`;
  if (running.has(key)) return;
  running.add(key);
  try {
    const db = () => bb.storage.database();
    const route = liveRoute(db(), ref);
    if (!route || route.state !== "pending" || route.delivery !== "queued") return;
    const evidence = evidenceOf(await readThread(bb, binding.thread_id), route);
    if (evidence.kind === "inconclusive") { bb.log.warn(`oracle_lookup_inconclusive tracker=${trackerId} question=${ref.questionId} cause=${evidence.reason}`); return; }
    if (evidence.kind === "absent") { dropRoute(bb, ref, binding.thread_id, evidence); return; }
    const packaged = await packageOracleCopy(bb, {
      threadId: binding.thread_id, text,
      authorize: () => claimInFlight(bb, ref, binding.thread_id),
      // The same claimed route, still live: only then does a refused edit become a standalone send.
      recheck: () => { const live = liveRoute(db(), ref, ["pending"]); return live?.delivery === "in_flight" && live.thread_id === binding.thread_id; },
    });
    if (packaged.kind === "stale") return;
    if (packaged.kind === "unknown") {
      // The host may or may not have applied the edit: never send a second copy. The owner can still take over.
      bb.log.warn(`oracle_update_inconclusive tracker=${trackerId} question=${ref.questionId} revision=${ref.revision}`);
      return;
    }
    if (packaged.kind === "send") {
      const sent = await packaged.completion;
      if (!sent.ok) {
        if (isDefiniteSendFailure(sent.error)) { returnToOwner(bb, ref, "send_refused"); return; }
        // The host may or may not have taken it: never resend, and never read this as a failure. The owner can still take over.
        bb.log.warn(`oracle_send_inconclusive tracker=${trackerId} question=${ref.questionId} revision=${ref.revision}`);
        return;
      }
    }
    settleAccepted(bb, ref);
  } catch (error) {
    bb.log.warn(`oracle_dispatch_failed tracker=${trackerId} question=${ref.questionId} cause=${error instanceof Error ? error.name : "error"}`);
  } finally { running.delete(key); }
}

export function dispatchOracle(bb: BbPluginApi, snapshot: OracleSnapshot | undefined): void {
  if (!snapshot) return;
  if (snapshot.binding.session_type === "card") { void dispatchCard(bb, snapshot); return; }
  deliver(bb, snapshot);
}

/** Sends one copy to the session the snapshot names. */
function deliver(bb: BbPluginApi, snapshot: OracleSnapshot): void {
  if (snapshot.route) { void dispatchAutonomous(bb, snapshot); return; }
  const { binding, trackerId, taskId, text } = snapshot;
  const prior = chains.get(binding.thread_id) ?? Promise.resolve();
  const next = prior.then(async () => {
    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try { thread = await bb.sdk.threads.get({ threadId: binding.thread_id }); }
    catch (error) {
      const cause = typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "not_found" : "unavailable";
      bb.log.warn(`oracle_lookup_${cause} tracker=${trackerId} thread=${binding.thread_id}`);
      failOpinion(bb, snapshot.opinionRequest, `Oracle session ${cause}`);
      if (cause === "not_found") onThreadGone(bb, { id: binding.thread_id }, cause);
      return;
    }
    try {
      if (thread?.id === binding.thread_id && (thread.deletedAt != null || thread.archivedAt != null)) onThreadGone(bb, thread, thread.deletedAt != null ? "deleted" : "archived");
      if (!thread || thread.id !== binding.thread_id || thread.projectId !== binding.bb_project_id || thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping" || isSideChatShapedThread(thread)) { bb.log.warn(`oracle_lookup_unusable tracker=${trackerId} thread=${binding.thread_id}`); failOpinion(bb, snapshot.opinionRequest, "Oracle session is unavailable"); return; }
      // Read again at each write boundary: the binding and mode may change while the queue or the host is being read.
      const bound = () => {
        const current = bb.storage.database().prepare<[string, string, string], Binding>(`SELECT * FROM ${ORACLE_BINDINGS} WHERE task_id=? AND tracker_id=? AND audience=?`).get(taskId, trackerId, binding.audience);
        return Boolean(current && current.thread_id === binding.thread_id && current.bb_project_id === binding.bb_project_id && current.mode === binding.mode);
      };
      const authorized = () => bound() && (!snapshot.opinionRequest || currentRequest(bb, snapshot.opinionRequest));
      if (!authorized()) { failOpinion(bb, snapshot.opinionRequest, "Oracle session changed"); return; }
      if (snapshot.opinionRequest) {
        const events = await bb.sdk.threads.events.list({ threadId: binding.thread_id, types: ["client/turn/requested"], order: "desc", limit: "1", signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
        snapshot.opinionRequest.threadId = binding.thread_id;
        snapshot.opinionRequest.afterSeq = Number(events[0]?.seq ?? 0);
      }
      const packaged = await packageOracleCopy(bb, { threadId: binding.thread_id, text, authorize: authorized, recheck: authorized });
      if (packaged.kind === "unknown") bb.log.warn(`oracle_update_inconclusive tracker=${trackerId} thread=${binding.thread_id}`);
      else if (packaged.kind === "send") {
        const result = await packaged.completion;
        if (!result.ok) {
          bb.log.warn(`oracle_send_failed tracker=${trackerId} thread=${binding.thread_id}`);
          if (isDefiniteSendFailure(result.error)) failOpinion(bb, snapshot.opinionRequest, "Could not deliver to Oracle");
        }
      }
      if (snapshot.opinionRequest && (packaged.kind === "merged" || packaged.kind === "send")) snapshot.opinionRequest.accepted = true;
    } catch { bb.log.warn(`oracle_send_failed tracker=${trackerId} thread=${binding.thread_id}`); failOpinion(bb, snapshot.opinionRequest, "Could not deliver to Oracle"); }
  });
  chains.set(binding.thread_id, next);
  void next.finally(() => { if (chains.get(binding.thread_id) === next) chains.delete(binding.thread_id); });
}

/** A start in flight: the questions that joined it, and the session it bound, if any. */
type Start = { joined: OracleSnapshot[]; done: Promise<string | undefined> };
const starts = new WeakMap<BbPluginApi, Map<string, Start>>();

/**
 * The card's own session: the bound one gets the question; otherwise the question joins the start in flight, or begins one. The question that
 * begins it goes in the session's brief; a joined one is sent once the session is bound.
 */
async function dispatchCard(bb: BbPluginApi, snapshot: OracleSnapshot): Promise<void> {
  try {
    const { binding, taskId, trackerId } = snapshot;
    let threadId: string | undefined = binding.thread_id;
    if (!threadId) {
      const db = bb.storage.database();
      // The open period the start belongs to: a card closed and opened again gets a session of its own, in either mode.
      const closed = db.prepare<[string], { id: string }>("SELECT id FROM task_closures WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(taskId)?.id ?? "";
      const key = [taskId, trackerId, binding.audience, binding.generation, closed].join("\u0000");
      let running = starts.get(bb);
      if (!running) starts.set(bb, running = new Map());
      const start = running.get(key);
      if (!start) {
        // Claimed before the start, so nothing else sends the question that goes in the brief.
        if (snapshot.route && !claimInFlight(bb, snapshot.route, "")) return;
        const joined = [snapshot];
        const begun: Start = { joined, done: startSession(bb, snapshot, closed, joined).finally(() => { if (running.get(key) === begun) running.delete(key); }) };
        running.set(key, begun);
        await begun.done;
        return;
      }
      start.joined.push(snapshot);
      threadId = await start.done;
    }
    if (threadId) deliver(bb, { ...snapshot, binding: { ...binding, thread_id: threadId } });
  } catch (error) {
    bb.log.warn(`oracle_dispatch_failed tracker=${snapshot.trackerId} question=${snapshot.questionId} cause=${error instanceof Error ? error.name : "error"}`);
    failOpinion(bb, snapshot.opinionRequest, "Could not start Oracle");
  }
}

/** No session for these questions: in autonomous mode each goes back to the owner, in test mode its copy is skipped. No retry. */
function startFailed(bb: BbPluginApi, joined: readonly OracleSnapshot[], reason: string): void {
  for (const snapshot of joined) {
    bb.log.warn(`oracle_start_failed tracker=${snapshot.trackerId} question=${snapshot.questionId} reason=${reason}`);
    if (snapshot.route) returnToOwner(bb, snapshot.route, "start_failed");
    failOpinion(bb, snapshot.opinionRequest, `Could not start Oracle: ${reason}`);
  }
}

/**
 * The session's brief: its role and the question it is started for. It can answer before Work Board has bound it, so the brief says what to
 * do then. The UI Oracle's project starts sessions as the decision Oracle, so its brief names its own role file.
 */
function briefOf(audience: OracleAudience, key: string, question: string): string {
  const role = audience === "ui"
    ? `You are the UI Oracle of card ${key}, not the decision Oracle. Read instructions/ui/role.md and follow it. The first question of this card is below: answer it now. Later mockup checks and interface decisions will come to you as Work Board messages.`
    : `You are the Oracle of card ${key}. The first decision question of this card is below: answer it now. Later ones will come to you as Work Board messages.`;
  return `${role} If the answer tool says this session is not registered yet, make the same call again in a few seconds; this overrides the instruction to stop on a rejection.\n\n${question}`;
}

/** Starts the session and binds it. The joined list still grows while this runs: the result touches only those questions. */
async function startSession(bb: BbPluginApi, first: OracleSnapshot, closedBefore: string, joined: OracleSnapshot[]): Promise<string | undefined> {
  const { binding, taskId, trackerId } = first;
  const db = () => bb.storage.database();
  let threadId: string;
  // The history's provisional start: the first turn begins during the start call, and the host's own time replaces it.
  let startedAt: string;
  try {
    const projectId = binding.bb_project_id;
    if (!projectId) { startFailed(bb, joined, "no_project"); return; }
    const card = db().prepare<[string], { key: string; linked: string | null }>(
      "SELECT p.prefix || '-' || t.number AS key, p.linked_bb_project_id AS linked FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);
    if (!card?.linked) { startFailed(bb, joined, "no_linked_project"); return; }
    if (card.linked === projectId) { startFailed(bb, joined, "linked_project"); return; }
    startedAt = nowIso();
    const result = await callTierStart(bb, {
      projectId, tierProjectId: card.linked, tier: binding.card_tier, reasoningLevel: binding.card_reasoning, permissionMode: "auto",
      title: `${ORACLE_NAMES[binding.audience]} · ${card.key}`,
      brief: briefOf(binding.audience, card.key, first.text),
    });
    if (result.outcome === "refused") { startFailed(bb, joined, result.reasonCode); return; }
    threadId = result.threadId;
  } catch (error) {
    startFailed(bb, joined, reasonCodeOf(errorMessage(error)) ?? "start_error");
    return;
  }

  const accepted = db().transaction((): { closureId: string } | "discarded" | "bound" => {
    insertOracleHistory(db(), threadId, taskId, startedAt, binding.audience);
    // Closed since the start began, even if open again: the session belongs to the period that close ended.
    const ended = db().prepare<[string, string], { id: string }>(
      "SELECT id FROM task_closures WHERE task_id=? AND rowid > COALESCE((SELECT rowid FROM task_closures WHERE id=?), 0) ORDER BY rowid LIMIT 1").get(taskId, closedBefore);
    if (ended) return { closureId: ended.id };
    const current = db().prepare<[string, string], Binding & { tracker_id: string }>(`SELECT * FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience=?`).get(taskId, binding.audience);
    if (!current || current.tracker_id !== trackerId || current.generation !== binding.generation) return "discarded";
    db().prepare("INSERT INTO oracle_sessions (thread_id, task_id, tracker_id, bb_project_id, audience) VALUES (?, ?, ?, ?, ?)").run(threadId, taskId, trackerId, binding.bb_project_id, binding.audience);
    const assign = db().prepare("UPDATE oracle_routes SET thread_id=?, updated_at=? WHERE question_id=? AND revision=? AND generation=? AND state='pending' AND thread_id=''");
    for (const { route } of joined) if (route) assign.run(threadId, nowIso(), route.questionId, route.revision, route.generation);
    return "bound";
  })();
  bb.realtime.publish("threads:changed", { taskId });
  const read = readOracleHistory(bb, threadId);
  if (accepted === "bound") {
    if (first.opinionRequest && currentRequest(bb, first.opinionRequest)) {
      first.opinionRequest.threadId = threadId;
      first.opinionRequest.afterSeq = 0;
      first.opinionRequest.accepted = true;
      void read.then(thread => thread?.status === "error" ? failOpinion(bb, first.opinionRequest, "Oracle session failed") : onThreadIdle(bb, threadId));
    }
    const { route } = first;
    if (route) {
      settleAccepted(bb, route);
      // A first turn that failed or ended before the binding found no route of its own.
      void read.then(thread => thread?.status === "error" ? void returnToOwner(bb, route, "thread_failed") : onThreadIdle(bb, threadId));
    }
    bb.realtime.publish("tasks:changed", { taskId, projectId: trackerId });
    return threadId;
  }
  for (const snapshot of joined) failOpinion(bb, snapshot.opinionRequest, "Oracle session could not be bound");
  bb.log.info(`oracle_start_unbound thread=${threadId} task=${taskId} reason=${accepted === "discarded" ? "settings_or_card_changed" : "card_closed"}`);
  if (accepted !== "discarded") await hooks.get(bb)?.lateOracle(accepted.closureId, threadId);
  return undefined;
}

type Lifecycle = { id: string; projectId: string };
const liveRoutesOf = (db: Database, threadId: string) => db.prepare<[string], RouteRow>("SELECT * FROM oracle_routes WHERE thread_id=? AND state IN ('pending','assigned')").all(threadId);
const refOf = (row: RouteRow): OracleRouteRef => ({ questionId: row.question_id, revision: row.revision, generation: row.generation });

/** The host reads that prove a session no longer exists; its event may have been missed. */
const GONE = ["archived", "deleted", "not_found"];

function noteOracleHistory(bb: BbPluginApi, threadId: string, host: OracleHostTimes, gone: boolean): void {
  const taskId = settleOracleHistory(bb.storage.database(), threadId, host, gone, nowIso());
  if (taskId) bb.realtime.publish("threads:changed", { taskId });
}

/** One host read for a session's history; a failed read changes nothing, a session unknown to the host has ended. Returns the thread it read. */
async function readOracleHistory(bb: BbPluginApi, threadId: string) {
  try {
    const read = await readThread(bb, threadId);
    if ("thread" in read) {
      if (read.thread?.id !== threadId) return;
      noteOracleHistory(bb, threadId, read.thread, false);
      return read.thread;
    }
    if (typeof read.error === "object" && read.error !== null && "code" in read.error && read.error.code === "thread_not_found") noteOracleHistory(bb, threadId, {}, true);
  } catch { bb.log.warn(`oracle_history_read_failed thread=${threadId}`); }
}

/** The host says the assigned thread is archived, deleted or unknown: each still-open routed revision of it goes back to the owner. */
export function onThreadGone(bb: BbPluginApi, thread: OracleHostTimes & { id: string; projectId?: string }, reason: string): void {
  const db = bb.storage.database();
  for (const row of liveRoutesOf(db, thread.id)) returnToOwner(bb, refOf(row), `thread_${reason}`);
  for (const request of requestMap(bb).values()) if (request.threadId === thread.id) failOpinion(bb, request, `Oracle session ${reason}`);
  // A card's own session that is gone is forgotten: the next question starts another.
  const bound = db.prepare<[string], { task_id: string; tracker_id: string }>("DELETE FROM oracle_sessions WHERE thread_id=? RETURNING task_id, tracker_id").get(thread.id);
  if (bound) bb.realtime.publish("tasks:changed", { taskId: bound.task_id, projectId: bound.tracker_id });
  // Also after a close, when the binding is already gone.
  noteOracleHistory(bb, thread.id, thread, true);
}

/**
 * A fresh failed event for the assigned thread, observed after the host accepted the routed revision. It proves a failure of the recipient, not
 * what became of this copy: an unrelated turn that failed while the copy waited counts too, which is the accepted early fallback. A failure seen
 * before acceptance, or an earlier error status, never reaches this.
 */
export function onThreadFailed(bb: BbPluginApi, thread: Lifecycle): void {
  for (const request of requestMap(bb).values()) if (request.threadId === thread.id && request.projectId === thread.projectId && request.accepted) failOpinion(bb, request, "Oracle session failed");
  for (const row of liveRoutesOf(bb.storage.database(), thread.id)) {
    if (row.state === "assigned" && row.delivery === "accepted" && row.bb_project_id === thread.projectId) returnToOwner(bb, refOf(row), "thread_failed");
  }
}

const TURN_PAGE = 100;
const TURN_PAGES = 5;

/** The routed revisions an ended turn of the session took. A copy still queued, or taken by a turn that has not completed, is not among them. */
async function takenByEndedTurn<T extends { question_id: string; revision: number; afterSeq?: number }>(bb: BbPluginApi, threadId: string, rows: readonly T[]): Promise<T[]> {
  const waiting = new Set(rows);
  const taken: T[] = [];
  const ended = new Set<string>();
  const turnOfRequest = new Map<string, string>();
  let beforeSeq: string | undefined;
  // Newest first, so a turn's completion and acceptance are read before the request that carried the text.
  for (let page = 0; page < TURN_PAGES && waiting.size; page++) {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/completed", "turn/input/accepted", "client/turn/requested"], order: "desc", limit: String(TURN_PAGE), ...(beforeSeq ? { beforeSeq } : {}), signal: AbortSignal.timeout(historyLimits.readTimeoutMs) });
    for (const event of events) {
      const data = event.data as { requestId?: string; clientRequestId?: string };
      if (event.type === "client/turn/requested") {
        const turn = turnOfRequest.get(data.requestId ?? "");
        if (!turn || !ended.has(turn)) continue;
        const texts = deliveredTexts(data);
        for (const row of waiting) {
          if (Number(event.seq) <= (row.afterSeq ?? 0)) continue;
          if (!texts.some(text => text.includes(`"questionId":"${row.question_id}","revision":${row.revision},`))) continue;
          waiting.delete(row);
          taken.push(row);
        }
      } else if (event.scope.kind === "turn") {
        if (event.type === "turn/completed") ended.add(event.scope.turnId);
        else if (data.clientRequestId) turnOfRequest.set(data.clientRequestId, event.scope.turnId);
      }
    }
    if (events.length < TURN_PAGE) break;
    beforeSeq = String(events.at(-1)!.seq);
  }
  return taken;
}

/**
 * The assigned session ended a turn: each still-open question that an ended turn took goes back to the owner, or it would stay with Oracle
 * for good. A session that runs again, or has background work, ends another turn later and is judged then.
 */
export async function onThreadIdle(bb: BbPluginApi, threadId: string): Promise<void> {
  const rows = liveRoutesOf(bb.storage.database(), threadId);
  const pending = [...requestMap(bb).values()].filter(request => request.threadId === threadId && currentRequest(bb, request));
  if (!rows.length && !pending.length) return;
  try {
    const [thread] = await bb.sdk.threads.list({ threadIds: [threadId], limit: 1, includeHidden: true });
    if (thread?.id !== threadId || (thread.status !== "idle" && thread.status !== "error")) return;
    const { activeBackgroundAgentCount, activeBackgroundCommandCount, activeWorkflowCount } = thread.activity;
    if (activeBackgroundAgentCount + activeBackgroundCommandCount + activeWorkflowCount > 0) return;
    for (const row of await takenByEndedTurn(bb, threadId, rows)) returnToOwner(bb, refOf(row), "turn_ended_unanswered");
    const copies = pending.map(request => ({ question_id: request.questionId, revision: request.revision, afterSeq: request.afterSeq, request }));
    for (const copy of await takenByEndedTurn(bb, threadId, copies)) failOpinion(bb, copy.request, "Oracle finished without saving an opinion");
  } catch (error) {
    bb.log.warn(`oracle_turn_check_failed thread=${threadId} cause=${errorMessage(error).slice(0, 80)}`);
  }
}

/**
 * Once per plugin activation: reads each Oracle session whose history has no end, sends again what was never submitted, and reads the assigned
 * thread once for every still-open assigned or in-flight revision. Definitive evidence returns the revision to the owner; an inconclusive read keeps it and says so. A usable session is judged as if its turn had just ended, for an end missed while the plugin was not loaded. Nothing here resends an in-flight row.
 */
export async function recoverOracle(bb: BbPluginApi, snapshotOf: (questionId: string) => OracleSnapshot | undefined): Promise<void> {
  const db = bb.storage.database();
  const rows = db.prepare<[], RouteRow>("SELECT * FROM oracle_routes WHERE state IN ('pending','assigned')").all();
  const history = openOracleHistoryThreads(db).map(threadId => readOracleHistory(bb, threadId));
  await Promise.all([...history, ...rows.map(async row => {
    const ref = refOf(row);
    if (!liveRoute(db, ref)) return;
    // A restart during the start of the card's session: that session is never bound, so a new one starts with the question.
    if (!row.thread_id) {
      db.prepare("UPDATE oracle_routes SET delivery='queued', updated_at=? WHERE question_id=? AND revision=? AND generation=? AND state='pending' AND thread_id=''").run(nowIso(), ref.questionId, ref.revision, ref.generation);
      const snapshot = snapshotOf(row.question_id);
      if (snapshot?.route) await dispatchCard(bb, snapshot);
      return;
    }
    if (row.state === "pending" && row.delivery === "queued") {
      const snapshot = snapshotOf(row.question_id);
      if (snapshot?.route && snapshot.route.revision === row.revision && snapshot.route.generation === row.generation) await dispatchAutonomous(bb, snapshot);
      return;
    }
    const evidence = evidenceOf(await readThread(bb, row.thread_id), row);
    if (evidence.kind === "absent") dropRoute(bb, ref, row.thread_id, evidence);
    else if (evidence.kind === "inconclusive") bb.log.warn(`oracle_recovery_inconclusive question=${row.question_id} revision=${row.revision} cause=${evidence.reason}`);
    else await onThreadIdle(bb, row.thread_id);
  })]);
}

/** The snapshot of a stored routed revision, rebuilt from the saved question; undefined when the route is not the question's current revision. */
export function rebuildSnapshot(db: Database, question: TaskQuestion): OracleSnapshot | undefined {
  const row = db.prepare<[string], RouteRow>("SELECT * FROM oracle_routes WHERE question_id=?").get(question.id);
  if (!row || row.revision !== question.revision || row.state !== "pending") return undefined;
  const card = db.prepare<[string], { id: string; title: string; key: string }>("SELECT t.id, t.title, p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(question.taskId);
  if (!card) return undefined;
  const binding = db.prepare<[string, string], Binding>(`SELECT * FROM ${ORACLE_BINDINGS} WHERE task_id=? AND audience=?`).get(question.taskId, row.audience);
  if (!binding) return undefined;
  return { trackerId: row.tracker_id, taskId: question.taskId, questionId: question.id, binding: { ...binding, bb_project_id: row.bb_project_id, thread_id: row.thread_id, mode: "autonomous", generation: row.generation }, text: textOf(db, row.audience, card, question, "autonomous"), route: refOf(row) };
}
