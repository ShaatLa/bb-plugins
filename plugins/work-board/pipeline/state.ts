/**
 * The planning pipeline's stored state. A triaged `planning` card is planned by three fresh sessions (discovery, planner, critic) and ends
 * Ready for Dev, Decomposed or Blocked. Everything here is read from stored records, so a restart or a repeated sweep decides the same.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { hasCurrentLead } from "../queue/auto-eligibility";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { START_QUEUE } from "../queue/store";
import type { PipelineStep } from "../schedule/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The session role a step attaches with; Spawn Gate calls the discovery session a scout. */
export const stepRole = (step: PipelineStep): string => (step === "discovery" ? "scout" : step);
/** The pipeline needs a version limit this low, so a disagreement with the critic ends at version 3. */
export const PIPELINE_MAX_VERSIONS = 3;

/** `owes` is the step whose session stopped the previous or current run, when one did. */
export type Run = { at: string; outcome: "ready" | "blocked" | null; questionId: string | null; owes: PipelineStep | null };

/**
 * The card's current run while the pipeline owns it: triage, planning and plan freeze on, a version limit of at most 3, the three step roles,
 * the planning route and no current lead, on a card that waits in the start queue or already had a step. A card with a lead keeps the ordinary rules.
 */
export function pipelineRun(db: Database, taskId: string): Run | null {
  if (hasCurrentLead(db, taskId)) return null;
  const row = db.prepare<[string, number, string], { at: string; run_at: string | null; outcome: Run["outcome"]; question_id: string | null; owes: PipelineStep | null; project_id: string }>(
    `SELECT tr.at, tr.run_at, tr.outcome, tr.question_id, tr.owes, t.project_id FROM task_triage tr JOIN tasks t ON t.id=tr.task_id JOIN projects p ON p.id=t.project_id
     WHERE tr.task_id=? AND tr.route='planning' AND t.type<>'epic' AND p.triage_enabled=1 AND p.planning IN ('optional','required')
       AND p.strict_planning='on' AND p.max_plan_iterations<=?
       AND (EXISTS (SELECT 1 FROM task_queue q WHERE q.task_id=t.id AND q.thread_id=?)
         OR EXISTS (SELECT 1 FROM scheduled_starts s WHERE s.task_id=t.id AND s.step IS NOT NULL))`,
  ).get(taskId, PIPELINE_MAX_VERSIONS, START_QUEUE);
  if (!row) return null;
  const roles = sessionRoleCatalog(db, row.project_id);
  if (!(["discovery", "planner", "critic"] as const).every((step) => isActiveRole(roles, stepRole(step)))) return null;
  return { at: row.run_at ?? row.at, outcome: row.outcome, questionId: row.question_id, owes: row.owes };
}

export type StepStart = { id: string; step: PipelineStep; threadId: string | null; state: string; createdAt: string; afterAttach: string | null; retryAfter: string | null };

/** Every step launch of the card, oldest first. */
export const stepStarts = (db: Database, taskId: string): StepStart[] =>
  db.prepare<[string], { id: string; step: PipelineStep; thread_id: string | null; state: string; created_at: string; after_attach: string | null; retry_after: string | null }>(
    "SELECT id, step, thread_id, state, created_at, after_attach, retry_after FROM scheduled_starts WHERE task_id=? AND step IS NOT NULL ORDER BY created_at, rowid",
  ).all(taskId).map((row) => ({ id: row.id, step: row.step, threadId: row.thread_id, state: row.state, createdAt: row.created_at, afterAttach: row.after_attach, retryAfter: row.retry_after }));

/** The sessions the pipeline started on this card. They never count as the card's executor. */
export const stepThreads = (db: Database, taskId: string): string[] => stepStarts(db, taskId).flatMap((row) => (row.threadId ? [row.threadId] : []));

export const isStepThread = (db: Database, taskId: string, threadId: string | null): boolean => threadId !== null && stepThreads(db, taskId).includes(threadId);

/** A step ran when a launch of it has a session, or may still get one; only a confirmed no-start is tried again. */
export const stepRan = (row: StepStart) => row.threadId !== null || row.state === "launching" || row.state === "unknown";

/** A link whose session is not working; no link means the session was archived or detached. */
const linkIdle = (db: Database, taskId: string, threadId: string): boolean => {
  const link = db.prepare<[string, string], { live_status: string }>("SELECT live_status FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, threadId);
  return !link || !["starting", "working"].includes(link.live_status);
};

/** The Context Pack a discovery session of this card saved; a pack from anyone else does not count. */
export function discoveryPack(db: Database, taskId: string, starts: readonly StepStart[]): { threadId: string } | null {
  const own = new Set(starts.flatMap((row) => (row.step === "discovery" && row.threadId ? [row.threadId] : [])));
  if (!own.size) return null;
  const authors = db.prepare<[string], { thread_id: string | null }>("SELECT json_extract(author,'$.threadId') AS thread_id FROM task_context_pack_versions WHERE task_id=? ORDER BY version DESC").all(taskId);
  const threadId = authors.find((row) => row.thread_id && own.has(row.thread_id))?.thread_id;
  return threadId ? { threadId } : null;
}

/** The planner session of this run that saved a plan version, if any. */
export function runPlanSaver(db: Database, taskId: string, run: Run, starts: readonly StepStart[]): string | null {
  const planners = starts.flatMap((row) => (row.step === "planner" && row.createdAt >= run.at && row.threadId ? [row.threadId] : []));
  const versions = db.prepare<[string, string], { author_thread: string | null }>("SELECT author_thread FROM task_plan_versions WHERE task_id=? AND created_at>=? ORDER BY version DESC").all(taskId, run.at);
  return versions.find((row) => row.author_thread && planners.includes(row.author_thread))?.author_thread ?? null;
}

export const planState = (db: Database, taskId: string) =>
  db.prepare<[string], { state: string; version: number }>("SELECT state, version FROM task_plans WHERE task_id=?").get(taskId);

/** Whether the current version still waits for a critic's decision: saved and not submitted, or in review without a verdict. */
export const awaitsCritic = (db: Database, taskId: string): boolean =>
  Boolean(db.prepare<[string], { one: number }>(
    `SELECT 1 AS one FROM task_plans p WHERE p.task_id=? AND (p.state='draft' OR (p.state='in_review'
       AND EXISTS (SELECT 1 FROM task_plan_reviews r WHERE r.task_id=p.task_id AND r.version=p.version AND r.outcome='pending')))`,
  ).get(taskId));

/** A session of a run that already ended: it is archived, so nothing is delivered to it. */
export function isPastStep(db: Database, taskId: string, threadId: string | null): boolean {
  const run = threadId === null ? null : pipelineRun(db, taskId);
  return run !== null && stepStarts(db, taskId).some((row) => row.threadId === threadId && row.createdAt < run.at);
}

/** Why the owner may not approve yet: on a critical pipeline card the lead starts on that approval, so the critic approves the version first. */
export function ownerApprovalRefusal(db: Database, taskId: string): string | null {
  if (!pipelineRun(db, taskId)) return null;
  const row = db.prepare<[string], { version: number; key: string }>(
    `SELECT p.version, pr.prefix || '-' || t.number AS key FROM task_plans p JOIN task_triage tr ON tr.task_id=p.task_id
     JOIN tasks t ON t.id=p.task_id JOIN projects pr ON pr.id=t.project_id WHERE p.task_id=? AND tr.critical=1`,
  ).get(taskId);
  if (!row) return null;
  const critics = stepStarts(db, taskId).flatMap((start) => (start.step === "critic" && start.threadId ? [start.threadId] : []));
  const approvers = db.prepare<[string, number], { reviewer_thread: string | null }>(
    "SELECT reviewer_thread FROM task_plan_reviews WHERE task_id=? AND version=? AND outcome='approved'",
  ).all(taskId, row.version);
  if (approvers.some((review) => review.reviewer_thread !== null && critics.includes(review.reviewer_thread))) return null;
  return `${row.key} is critical: its critic has not approved plan v${row.version} yet; approve it after the critic does`;
}

export const openQuestion = (db: Database, taskId: string): boolean =>
  Boolean(db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION}`).get(taskId));

export type Next = { kind: "step"; step: PipelineStep; run: string } | { kind: "lead" } | { kind: "wait"; why: string };

/** What the dispatcher starts for this card now; null for a card the pipeline does not apply to. */
export function nextStep(db: Database, taskId: string): Next | null {
  const run = pipelineRun(db, taskId);
  if (!run) return null;
  const plan = planState(db, taskId);
  if (plan?.state === "approved") return { kind: "lead" };
  if (run.outcome === "blocked") return { kind: "wait", why: "it is blocked and waits for the owner" };
  const starts = stepStarts(db, taskId);
  const ran = (step: PipelineStep) => starts.some((row) => row.step === step && row.createdAt >= run.at && stepRan(row));
  const start = (step: PipelineStep): Next => ({ kind: "step", step, run: run.at });
  const wait = (why: string): Next => ({ kind: "wait", why });
  const pack = discoveryPack(db, taskId, starts);
  if (!pack) return ran("discovery") ? wait("discovery has not saved a Context Pack yet") : start("discovery");
  // A critic that gave no decision is replaced: the saved version goes to the new one, without a planner or a new version.
  if (run.owes === "critic" && awaitsCritic(db, taskId)) return ran("critic") ? wait("the plan is in review") : start("critic");
  if (!ran("planner")) return linkIdle(db, taskId, pack.threadId) ? start("planner") : wait("discovery is still working");
  if (ran("critic")) return wait("the plan is in review");
  const planner = runPlanSaver(db, taskId, run, starts);
  if (!planner) return wait("the planner has not saved a plan yet");
  return linkIdle(db, taskId, planner) ? start("critic") : wait("the planner is still working");
}

export const BLOCKED_ON_QUESTION = "Planning: Blocked — the card waits for the owner's answer and the planning sessions end";

/** The step whose session this is, if any. */
export const stepOf = (db: Database, taskId: string, threadId: string | null | undefined): PipelineStep | null =>
  stepStarts(db, taskId).find((row) => row.threadId !== null && row.threadId === threadId)?.step ?? null;

/**
 * Whether an answer to this question belongs to the pipeline: it was asked by a step session or by Work Board for a step. Such an answer is
 * sent to nobody (its session is ended, and its parent is the manager); it reaches the next run. `blocked` says that this answer stopped the
 * run before a sweep did, so the caller records it; null for any other question.
 */
export function takePipelineAnswer(db: Database, question: { id: string; taskId: string; askedByThread?: string | null | undefined }): { blocked: boolean } | null {
  const run = pipelineRun(db, question.taskId);
  if (!run) return null;
  const step = stepOf(db, question.taskId, question.askedByThread);
  if (run.questionId !== question.id && !step) return null;
  return { blocked: markBlocked(db, question.taskId, step ?? undefined) };
}

/**
 * Stops the card's run; the sweep starts a new one once no question is open. `owes` names the step that stopped it (null: none), and is left
 * as it was when not given. True when the run was not already stopped.
 */
export function markBlocked(db: Database, taskId: string, owes?: PipelineStep | null): boolean {
  const before = db.prepare<[string], { outcome: Run["outcome"] }>("SELECT outcome FROM task_triage WHERE task_id=?").get(taskId);
  db.prepare<[string]>("UPDATE task_triage SET outcome='blocked' WHERE task_id=?").run(taskId);
  if (owes !== undefined) db.prepare<[PipelineStep | null, string]>("UPDATE task_triage SET owes=? WHERE task_id=?").run(owes, taskId);
  return before?.outcome !== "blocked";
}

/** Whether the owner split a card at the version limit and the split is still to be done; the pipeline's planner does it. */
export const splitChosen = (db: Database, taskId: string): boolean =>
  Boolean(db.prepare<[string], { one: number }>("SELECT 1 AS one FROM plan_iteration_holds WHERE task_id=? AND choice='split' AND retired=0 AND terminal_outcome IS NULL").get(taskId));
