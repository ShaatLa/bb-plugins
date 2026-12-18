import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../../api";
import { managerOf } from "../../queue/store";
import { questionSchema } from "../../shared/contract";
import { ORACLE_ANSWER_SOURCE_LINE, isReservedOracleName } from "../../db/oracle-routes";
import { getAttempt } from "../gate-store";
import { recordAudit } from "../store";
import { canonicalGrant, encodeGrant, encodePeerAnswer, GRANT_KEY, GRANT_PATH, GRANT_PEER_KEY, GRANT_PEER_LATE_KEY, grantHash, grantInputSchema, isSpent, pinFor, readGrantRecord, RESIDUAL, type ClosePair, type Grant } from "./grant";
import { callOperatorCloseGrant } from "./peer";
import { claimKey, doneKey, readOne } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** A refusal the caller hears as is. */
export class GrantRefusal extends Error {}

const refused = (message: string) => new GrantRefusal(`${message}; nothing was installed`);

/** `Question ID: …; revision: …`, the line every stored answer record ends with. */
const answerLine = (id: string, revision: number) => `Question ID: ${id}; revision: ${revision}`;
/**
 * The provenance of the answer as Work Board stored it when the answer was written, not the label it renders: exactly one answer record (the system comment the answer wrote) for
 * this question at this revision, written under the same author label, by no thread, with no agent-answer mark and no "answered for the owner" attribution. Anything missing,
 * ambiguous or agent-made is not the owner's answer.
 */
export function answerProvenanceBlock(db: Database, question: { id: string; taskId: string; revision: number; answeredBy: string | null }): string | null {
  const records = db.prepare<[string, string], { author_name: string; thread_id: string | null; kind: string; body: string }>("SELECT author_name, thread_id, kind, body FROM comments WHERE task_id=? AND kind='system' AND body LIKE ?")
    .all(question.taskId, `%\n${answerLine(question.id, question.revision)}`);
  if (records.length === 0) return "the stored record of the owner's answer is missing";
  if (records.length > 1) return "the stored record of the owner's answer is ambiguous";
  const record = records[0]!;
  if (record.thread_id !== null) return "the answer was recorded by a session, not by the owner app";
  if (record.author_name !== question.answeredBy) return "the stored answer record names another author than the question";
  const lines = record.body.split("\n");
  if (lines.some((line) => line === "Answer source: agent" || line.startsWith("Answered by @thread:") || line === "Owner request:")) return "the stored record shows the answer was made by an agent";
  // An Oracle answer is not the owner's: the marker is written only by the verified Oracle answer path, and the label is reserved, so either one refuses even a threadless record.
  if (lines.some((line) => line === ORACLE_ANSWER_SOURCE_LINE) || isReservedOracleName(question.answeredBy) || isReservedOracleName(record.author_name)) return "the answer was made by Oracle, not by the owner";
  return null;
}

/**
 * The owner's decision as Work Board stores it on the named card: that exact question at that exact revision (a later revision, an edit, a re-answer or a withdrawal is a different
 * revision or a withdrawn question), with exactly that option, as Work Board's stored author attribution shows it (one answer record, no session, no agent marker or answered-for-the-owner
 * line). This is attribution, not proof: nothing here is cryptographic or host-attested.
 */
export function ownerDecisionBlock(db: Database, decision: { decisionId: string; decisionRevision: number; optionId: string }, cardId?: string): string | null {
  const row = db.prepare<[string], { payload: string; task_id: string }>("SELECT payload, task_id FROM task_questions WHERE id=?").get(decision.decisionId);
  if (!row) return "the owner's decision is not recorded in Work Board";
  if (cardId !== undefined && row.task_id !== cardId) return "the owner's decision is not on the named card";
  let question;
  try { question = questionSchema.parse(JSON.parse(row.payload)); } catch { return "the owner's decision could not be read"; }
  if (question.withdrawnAt || question.supersededBy) return "the owner's decision was withdrawn or replaced";
  if (question.revision !== decision.decisionRevision) return `the owner's decision is at revision ${question.revision}, not the approved ${decision.decisionRevision}`;
  if (question.history.some((entry) => entry.revision >= question.revision)) return "the owner's decision has an inconsistent revision history";
  if (!question.answeredBy || /^agent \(/.test(question.answeredBy)) return "the owner's decision was not answered by the owner app";
  if (question.selectedOptionIds.length !== 1 || question.selectedOptionIds[0] !== decision.optionId || !question.options.some((option) => option.id === decision.optionId)) return "the owner's decision does not select the approved option";
  return answerProvenanceBlock(db, { id: question.id, taskId: question.taskId, revision: question.revision, answeredBy: question.answeredBy });
}

/**
 * Registers the grant. The caller is the host-attested thread of the agent tool (the CLI cannot write: its thread id is caller-supplied) and must be the current manager of the named card's
 * project; the pin, the owner's own answer and Work Board's stored records decide what can be registered. In this one operation Work Board writes its record once, then asks Spawn Gate
 * to install its own copy once with the same content, and stores Spawn Gate's answer; closes stay refused until that answer is `installed` or `present`. The same grant again, while it is
 * not yet confirmed, repeats only the Spawn Gate call; once confirmed it only reads back. Any failure before the record writes nothing, except one audit row of a refused grant that
 * names no value of the rejected text.
 */
export async function registerGrant(bb: BbPluginApi, store: TasksApiStore, input: { caller: string | undefined; key: string; text: string }): Promise<{ ok: boolean; text: string }> {
  const db: Database = bb.storage.database();
  const pin = pinFor(bb);
  let task = store.tasks.getTaskByKey(input.key) ?? undefined;
  const caller = input.caller;
  // A retry takes its authority only from the stored registration: its decision card, that card's tracker, the manager configured now and (below) a fresh read of the stored question.
  // Whatever card the retry names must be that same card; nothing it supplies is used, and a refusal here writes nothing.
  if (db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM active_card_audit WHERE path=? AND dedupe=?").get(GRANT_PATH, GRANT_KEY)) {
    const stored = readGrantRecord(bb);
    if (!stored.ok) throw new GrantRefusal(`An owner-approved close is recorded but cannot be used (${stored.reason}); nothing was written`);
    const card = store.tasks.getTask(stored.grant.decisionTaskId);
    if (!card || !caller?.startsWith("thr_") || managerOf(db, card.projectId) !== caller) throw new GrantRefusal("Only the current manager of the stored registration's project can repeat it; nothing was read or written");
    if (!task || task.id !== card.id) throw new GrantRefusal("The retry names a different card than the stored registration; nothing was written");
    task = card;
  }
  if (!task || !caller?.startsWith("thr_") || managerOf(db, task.projectId) !== caller) throw new GrantRefusal("Only the current manager of the card's project can register the owner-approved close; nothing was read or installed");
  const refuseAndLog = (reason: string) => {
    const fingerprint = createHash("sha256").update(input.text, "utf8").digest("hex").slice(0, 16);
    recordAudit(db, { projectId: task.projectId, taskId: null, taskKey: null, path: GRANT_PATH, actor: caller, outcome: "refused", occupancy: null, limit: null, cause: `an owner-approved close grant was refused (${reason}); the text itself is not recorded (fingerprint ${fingerprint})`, dedupe: `refused-grant:${fingerprint}` });
    return refused(`The grant was refused: ${reason}`);
  };
  let parsed;
  try { parsed = grantInputSchema.safeParse(JSON.parse(input.text)); } catch { throw refuseAndLog("it is not valid JSON"); }
  if (!parsed.success) throw refuseAndLog("it does not have the exact shape of three unique pairs");
  const canonical = canonicalGrant(parsed.data);
  const hash = grantHash(canonical);
  if (hash !== pin) throw refuseAndLog("it is not the approved grant (its hash does not match this release)");
  // Work Board's own record, written once.
  store.transaction(() => {
    if (db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM active_card_audit WHERE path=? AND dedupe=?").get(GRANT_PATH, GRANT_KEY)) return;
    const decision = ownerDecisionBlock(db, parsed.data, task.id);
    if (decision) throw refused(`The owner's approval is not usable: ${decision}`);
    const pairs: ClosePair[] = parsed.data.pairs.map((given) => {
      const attempt = getAttempt(db, given.attemptId);
      const card = attempt && store.tasks.getTask(attempt.taskId);
      const project = card && store.tasks.getProject(card.projectId);
      if (!attempt || !card || !project || card.key !== given.key || attempt.taskKey !== given.key || attempt.reservationId !== given.reservationId || card.projectId !== attempt.projectId)
        throw refused(`${given.key}: Work Board's records do not show that attempt on that card with that reservation`);
      if (attempt.state !== "unknown" || attempt.threadId !== null) throw refused(`${given.key}: the attempt is ${attempt.state}${attempt.threadId ? " with a bound child" : ""}, not an unknown one without a child`);
      if (project.linkedBbProjectId !== attempt.bbProjectId) throw refused(`${given.key}: the card's tracker is not linked to the attempt's bb project`);
      const staffing = db.prepare<[string], { one: number }>("SELECT 1 AS one FROM staffing_attempts WHERE attempt_id=?").get(attempt.attemptId) !== undefined;
      return { key: given.key, attemptId: given.attemptId, reservationId: given.reservationId, childThreadId: given.childThreadId, taskId: attempt.taskId, workBoardProjectId: attempt.projectId, bbProjectId: attempt.bbProjectId, parentThreadId: attempt.parentThreadId, role: attempt.role, staffing };
    });
    db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(task.projectId, null, null, new Date().toISOString(), GRANT_PATH, caller, "held", null, null,
        encodeGrant(`owner-approved close registered by ${caller} for owner decision ${parsed.data.decisionId} (revision ${parsed.data.decisionRevision}, option ${parsed.data.optionId}): three exact attempts, hash ${hash}; nothing is closed or spent by registering it. ${RESIDUAL}`, { v: 1, canonical, hash, installedBy: caller, pairs, decisionTaskId: task.id, decisionTaskKey: task.key, residual: RESIDUAL }), GRANT_KEY);
  });
  const record = readGrantRecord(bb);
  if (!record.ok) throw refused(`The record could not be read back (${record.reason})`);
  if (record.grant.hash !== hash) throw refused("An owner-approved close is already installed and is never replaced");
  if (record.ready) return { ok: true, text: `Already registered; nothing was written.\n${describeGrant(bb)}` };
  // Completing a held mirror: the stored question is read again, at the stored revision and option, before anything is sent. Spawn Gate gets exactly the stored content.
  const owner = ownerDecisionBlock(db, { decisionId: record.grant.decisionId, decisionRevision: record.grant.decisionRevision, optionId: record.grant.optionId }, record.grant.decisionTaskId);
  if (owner) throw refused(`The owner's approval is not usable: ${owner}; nothing was sent to Spawn Gate`);
  // Spawn Gate's own copy, once, with the same content and the verified manager.
  const answer = await callOperatorCloseGrant(bb, { decisionId: record.grant.decisionId, decisionRevision: record.grant.decisionRevision, optionId: record.grant.optionId, operatorThreadId: caller,
    pairs: record.grant.pairs.map((pair) => ({ taskKey: pair.key, attemptId: pair.attemptId, reservationId: pair.reservationId, childThreadId: pair.childThreadId, workBoardProjectId: pair.workBoardProjectId })) });
  const message = answer.status === "held" ? answer.message.slice(0, 300) : undefined;
  // A confirmed state never goes back: a held reply that arrives after Spawn Gate already answered installed or present (a delayed answer of an earlier retry) is only an audit event.
  const now = readGrantRecord(bb);
  const late = answer.status === "held" && now.ok && now.ready;
  db.prepare<(string | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(task.projectId, null, null, new Date().toISOString(), GRANT_PATH, caller, "held", null, null, encodePeerAnswer(`Spawn Gate answered the registration of grant ${hash}: ${answer.status}${message ? ` (${message})` : ""}${late ? "; late, after the grant was already confirmed, so it changes nothing" : ""}`, hash, answer.status, message), late ? GRANT_PEER_LATE_KEY : GRANT_PEER_KEY);
  if (late) return { ok: true, text: `Spawn Gate's confirmation had already arrived; this late held answer was only recorded.\n${describeGrant(bb)}` };
  if (answer.status === "held") return { ok: false, text: `Work Board's record is installed, but Spawn Gate answered held (${message}). Every close stays refused until an exact repeat of this registration gets installed or present from Spawn Gate.` };
  return { ok: true, text: `Registered the owner-approved close (hash ${hash}); Spawn Gate answered ${answer.status}. Nothing is closed by registering it.\n${describeGrant(bb)}` };
}

/** What the operator sees: the installed grant, its verified hash, Spawn Gate's stored answer and each row's state. */
export function describeGrant(bb: BbPluginApi): string {
  const db: Database = bb.storage.database();
  const read = readGrantRecord(bb);
  if (!read.ok) return `No usable owner-approved close: ${read.reason}.`;
  const g = read.grant;
  const rows = g.pairs.map((pair) => {
    const claim = readOne(db, claimKey(pair.attemptId));
    const done = readOne(db, doneKey(pair.attemptId));
    const state = isSpent(db, pair) ? (done !== undefined && done !== "ambiguous" ? "spent (closed)" : "spent (released, completion pending)") : claim !== undefined ? "claimed, not settled" : "unspent";
    return `  ${pair.key}  ${pair.attemptId}  ${pair.reservationId}  child ${pair.childThreadId}  ${state}`;
  });
  const peer = read.peer ? `Spawn Gate answered ${read.peer.status}${read.peer.message ? ` (${read.peer.message})` : ""} at ${read.peer.at}` : "Spawn Gate has not answered";
  return [`Owner-approved close registered ${g.installedAt} by ${g.installedBy}; verified hash ${g.hash}`, `decision ${g.decisionId} revision ${g.decisionRevision} option ${g.optionId}`, `${peer}; ${read.ready ? "ready: closes may run" : "NOT ready: every close is refused"}`, ...rows, RESIDUAL].join("\n");
}

export interface GrantView {
  installed: boolean; ready?: boolean; reason?: string; hash?: string; decisionId?: string; decisionRevision?: number; optionId?: string; installedBy?: string; installedAt?: string;
  spawnGate?: { status: string; message?: string; at: string } | null;
  pairs?: { key: string; attemptId: string; reservationId: string; childThreadId: string; taskId: string; workBoardProjectId: string; bbProjectId: string; parentThreadId: string; role: string; staffing: boolean; state: "unspent" | "claimed" | "spent" }[];
}
/** The installed grant for a machine reader: the decision, the three pairs with their child ids and derived binding, Spawn Gate's stored answer and each row's state. */
export function grantView(bb: BbPluginApi): GrantView {
  const db: Database = bb.storage.database();
  const read = readGrantRecord(bb);
  if (!read.ok) return { installed: false, reason: read.reason };
  const g: Grant = read.grant;
  return { installed: true, ready: read.ready, hash: g.hash, decisionId: g.decisionId, decisionRevision: g.decisionRevision, optionId: g.optionId, installedBy: g.installedBy, installedAt: g.installedAt,
    spawnGate: read.peer ? { status: read.peer.status, ...(read.peer.message ? { message: read.peer.message } : {}), at: read.peer.at } : null,
    pairs: g.pairs.map((pair) => ({ ...pair, state: isSpent(db, pair) ? "spent" as const : readOne(db, claimKey(pair.attemptId)) !== undefined ? "claimed" as const : "unspent" as const })) };
}
