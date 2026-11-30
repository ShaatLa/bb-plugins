import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { questionSchema, type PlanAuthor, type PlanRecap, type PlanReview, type PlanVersion, type SaveTaskPlanInput, type TaskPlanHead } from "../shared/contract";
import { recapHash } from "./recap";
import { assertNoSecrets } from "../shared/secret-guard.js";
import { isNotStarted } from "../shared/status-roles";
import { isClosedStatus, planningStatusOf } from "../shared/workflow-policy";
import { statusLabel } from "../shared/statuses.js";
import { planningOffMessage, planningOn, planningRequired } from "../shared/project-settings";
import { isPaused, submitRefusal } from "./pause";
import { syncPlanDebt } from "../plan-debt/store";
import { countPlanChanges, diffPlanBodies, type PlanDiff } from "../shared/plan-diff";
import {
  assertPlanText,
  PlanEditError,
  planAdvisory,
  replaceFragment,
  replaceSection,
  type PlanOp,
  type PlanState,
} from "../shared/plan";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type PlanErrorCode = "planning_off" | "plan_conflict" | "plan_no_change" | "plan_invalid" | "plan_archived" | "plan_state" | "secret_detected" | "plan_frozen" | "recap_unconfirmed";

/** A refused plan write; the message is written for the agent that has to react to it. */
export class PlanError extends Error {
  constructor(
    readonly code: PlanErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

interface AuthorColumns {
  author_kind: "agent" | "person";
  author_thread: string | null;
  author_name: string;
}
interface PlanRow extends AuthorColumns {
  task_id: string;
  format: "markdown";
  version: number;
  body: string;
  state: PlanState;
  updated_at: string;
  reviewer_kind: "owner" | "thread" | null;
  reviewer_thread: string | null;
  review_version: number | null;
  approved_version: number | null;
  approved_at: string | null;
  scope_changed_at: string | null;
  recap_confirmed_hash: string | null;
  recap_confirmed_version: number | null;
  recap_confirmed_at: string | null;
  recap_confirmed_by: string | null;
  recap_first_confirmed_at: string | null;
  recap_requested_version: number | null;
  recap_requested_by: string | null;
  first_approved_version: number | null;
}
interface ReviewRow {
  task_id: string;
  version: number;
  reviewer_kind: "owner" | "thread";
  reviewer_thread: string | null;
  submitted_by_thread: string | null;
  submitted_at: string;
  outcome: PlanReview["outcome"];
  decided_at: string | null;
  decided_by: string | null;
}
interface VersionRow extends AuthorColumns {
  task_id: string;
  version: number;
  body: string;
  base_version: number;
  op: PlanOp;
  target: string | null;
  summary: string;
  added: number;
  removed: number;
  created_at: string;
}

/** One task's plan as stored in an export: the current plan plus every version with its body, and the recap confirmation columns. */
export interface CapturedPlan extends Omit<TaskPlanHead, "taskId" | "recap"> {
  body: string;
  recapConfirmedHash: string | null;
  recapConfirmedVersion: number | null;
  recapConfirmedAt: string | null;
  recapConfirmedBy: string | null;
  recapFirstConfirmedAt: string | null;
  recapRequestedVersion: number | null;
  recapRequestedBy: string | null;
  versions: Array<PlanVersion & { body: string }>;
}

/** Ends the open review attempt of a task, if there is one. Callers run it inside the transaction that changes the plan. */
export function closePendingReview(db: Database, taskId: string, outcome: Exclude<PlanReview["outcome"], "pending">, decidedBy: string): void {
  db.prepare("UPDATE task_plan_reviews SET outcome = ?, decided_at = ?, decided_by = ? WHERE task_id = ? AND outcome = 'pending'").run(outcome, new Date().toISOString(), decidedBy, taskId);
}

/** Plans are a per-project setting; with planning off every plan operation is refused and the data stays untouched. */
export function assertPlanning(tasks: TasksStore, task: { projectId: string }): void {
  const project = tasks.getProject(task.projectId);
  if (project && !planningOn(project)) throw new PlanError("planning_off", planningOffMessage(project.prefix));
}

const author = (row: AuthorColumns): PlanAuthor => ({ kind: row.author_kind, threadId: row.author_thread, name: row.author_name });
/** Whether the owner's confirmation counts: the stored hash is the hash of the current recap text, and no scope change came after it. */
function recapConfirmed(row: PlanRow): boolean {
  const hash = recapHash(row.body);
  return hash !== null && hash === row.recap_confirmed_hash && (row.scope_changed_at === null || (row.recap_confirmed_at ?? "") > row.scope_changed_at);
}
const baseHead = (row: PlanRow, recap: PlanRecap | null): TaskPlanHead => ({
  taskId: row.task_id,
  format: row.format,
  version: row.version,
  state: row.state,
  updatedAt: row.updated_at,
  updatedBy: author(row),
  // A plan stored before reviewers existed has no reviewer, which means the owner.
  reviewer: { kind: row.reviewer_kind ?? "owner", threadId: row.reviewer_thread },
  reviewVersion: row.review_version,
  approvedVersion: row.approved_version,
  approvedAt: row.approved_at,
  scopeChangedAt: row.scope_changed_at,
  recap,
  firstApprovedVersion: row.first_approved_version,
});
const reviewOf = (row: ReviewRow): PlanReview => ({
  version: row.version,
  reviewer: { kind: row.reviewer_kind, threadId: row.reviewer_thread },
  submittedByThread: row.submitted_by_thread,
  submittedAt: row.submitted_at,
  outcome: row.outcome,
  decidedAt: row.decided_at,
  decidedBy: row.decided_by,
});
const versionOf = (row: VersionRow): PlanVersion => ({
  version: row.version,
  baseVersion: row.base_version,
  op: row.op,
  target: row.target,
  summary: row.summary,
  author: author(row),
  createdAt: row.created_at,
  added: row.added,
  removed: row.removed,
});
const capturedOf = (row: PlanRow, versions: VersionRow[]): CapturedPlan => ({
  format: row.format,
  version: row.version,
  body: row.body,
  state: row.state,
  updatedAt: row.updated_at,
  updatedBy: author(row),
  reviewer: { kind: row.reviewer_kind ?? "owner", threadId: row.reviewer_thread },
  reviewVersion: row.review_version,
  approvedVersion: row.approved_version,
  approvedAt: row.approved_at,
  firstApprovedVersion: row.first_approved_version,
  scopeChangedAt: row.scope_changed_at,
  recapConfirmedHash: row.recap_confirmed_hash,
  recapConfirmedVersion: row.recap_confirmed_version,
  recapConfirmedAt: row.recap_confirmed_at,
  recapConfirmedBy: row.recap_confirmed_by,
  recapFirstConfirmedAt: row.recap_first_confirmed_at,
  recapRequestedVersion: row.recap_requested_version,
  recapRequestedBy: row.recap_requested_by,
  versions: versions.map((version) => ({ ...versionOf(version), body: version.body })),
});

/**
 * The approved versions of a plan that was stored without them (a v<28 import): an approved plan has its current version and
 * `updatedAt` as the latest, the first is its earliest approved attempt when it has one; any other plan has the highest and the lowest
 * version of an approved attempt, and the highest one's decision time. The same rule as the migration's backfill.
 */
export function deriveApprovedVersions(
  plan: { state: PlanState; version: number; updatedAt: string },
  reviews: readonly Pick<PlanReview, "version" | "outcome" | "decidedAt">[],
): { approvedVersion: number | null; approvedAt: string | null; firstApprovedVersion: number | null } {
  const approved = reviews.filter((review) => review.outcome === "approved");
  const lowest = approved.length ? Math.min(...approved.map((review) => review.version)) : null;
  if (plan.state === "approved") return { approvedVersion: plan.version, approvedAt: plan.updatedAt, firstApprovedVersion: lowest ?? plan.version };
  const latest = approved.reduce<(typeof approved)[number] | undefined>((best, review) => (!best || review.version >= best.version ? review : best), undefined);
  return { approvedVersion: latest?.version ?? null, approvedAt: latest?.decidedAt ?? null, firstApprovedVersion: lowest };
}

/**
 * The legacy pass of release 0.126.0: the card's latest `spec` question (highest id, withdrawn ones count) is confirmed, that is its
 * first option is selected. Read at submit time; nothing was migrated. It covers the first approval only.
 */
export function legacySpecConfirmed(db: Database, taskId: string): boolean {
  const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE task_id = ? AND json_extract(payload, '$.spec') = 1 ORDER BY id DESC LIMIT 1").get(taskId);
  if (!row) return false;
  const question = questionSchema.parse(JSON.parse(row.payload));
  return !question.withdrawnAt && question.options.length > 0 && question.selectedOptionIds.includes(question.options[0]!.id);
}

/**
 * Why a plan of a strict project cannot be submitted, or null. The gate applies until the plan has been approved once, and again while
 * a `scope` change since the approval is pending; the Recap must be confirmed (after that scope change, when there is one).
 */
export function recapRefusal(row: PlanRow, taskKey: string): string | null {
  if (row.first_approved_version !== null && row.scope_changed_at === null) return null;
  if (recapHash(row.body) === null)
    return `${taskKey}: the plan has no Recap section. Add it at the top: bb work-board plan edit ${taskKey} --section "Recap" --file recap.md --base-version ${row.version} --summary "Recap" (what the owner gets and sees; out of scope; assumptions), then submit again: the owner confirms it in the Plan card.`;
  if (recapConfirmed(row)) return null;
  const unconfirmed = `the owner has not confirmed the Recap of plan v${row.version} yet.`;
  const lead = row.scope_changed_at !== null
    ? `${taskKey}: the plan has a scope change since the approval of v${row.approved_version}; the owner confirms its Recap first. ${unconfirmed[0]!.toUpperCase()}${unconfirmed.slice(1)}`
    : `${taskKey}: ${unconfirmed}`;
  return `${lead} Work Board asked the owner to confirm it in the Plan card and tells you when it is confirmed; then run bb work-board plan submit ${taskKey} --reviewer <thread>.`;
}

export function createPlanStore(db: Database, tasks: TasksStore) {
  function requireTask(taskId: string) {
    const task = tasks.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    assertPlanning(tasks, task);
    return task;
  }
  function requireEditable(taskId: string) {
    const task = requireTask(taskId);
    if (task.archivedAt) throw new PlanError("plan_archived", `${task.key} is archived; restore the task before changing its plan`);
    return task;
  }
  const planRow = (taskId: string) => db.prepare<[string], PlanRow>("SELECT * FROM task_plans WHERE task_id = ?").get(taskId);
  /** The Recap state of a plan in a project with strict planning; null when strict planning is off. */
  function recapState(row: PlanRow): PlanRecap | null {
    const task = tasks.getTask(row.task_id);
    if (!task || tasks.getProject(task.projectId)?.strictPlanning !== "on") return null;
    const confirmed = recapConfirmed(row);
    return {
      present: recapHash(row.body) !== null,
      confirmed,
      confirmedVersion: row.recap_confirmed_version,
      confirmedAt: row.recap_confirmed_at,
      confirmedBy: row.recap_confirmed_by,
      firstConfirmedAt: row.recap_first_confirmed_at,
      requested: row.recap_requested_version !== null && !confirmed,
    };
  }
  const headOf = (row: PlanRow): TaskPlanHead => baseHead(row, recapState(row));
  const versionRow = (taskId: string, version: number) =>
    db.prepare<[string, number], VersionRow>("SELECT * FROM task_plan_versions WHERE task_id = ? AND version = ?").get(taskId, version);

  function comment(taskId: string, by: PlanAuthor, body: string) {
    tasks.createComment({ taskId, kind: "system", authorName: by.name, body });
  }

  /** The plan head, or null when the task has no plan. */
  function head(taskId: string): TaskPlanHead | null {
    const row = planRow(taskId);
    return row ? headOf(row) : null;
  }

  function get(taskId: string, version?: number) {
    requireTask(taskId);
    const row = planRow(taskId);
    if (!row) return null;
    const requested = version === undefined || version === row.version ? undefined : versionRow(taskId, version);
    if (version !== undefined && version !== row.version && !requested)
      throw new Error(`Plan version ${version} does not exist; the current version is ${row.version}`);
    const source = requested ?? versionRow(taskId, row.version)!;
    return { ...headOf(row), paused: isPaused(db, taskId), requested: { ...versionOf(source), body: source.body } };
  }

  function listVersions(taskId: string) {
    requireTask(taskId);
    const rows = db
      .prepare<[string], VersionRow>("SELECT * FROM task_plan_versions WHERE task_id = ? ORDER BY version")
      .all(taskId);
    return { plan: head(taskId), versions: rows.map(versionOf) };
  }

  const save = db.transaction((input: SaveTaskPlanInput) => {
    const task = requireEditable(input.taskId);
    const current = planRow(input.taskId);
    const by = input.author;
    // A plan approved in a project with strict planning is frozen for agents, which declare each change as a defect fix or a scope change.
    const approvedFrom = current?.approved_version ?? null;
    const frozen = approvedFrom !== null && by.kind === "agent" && tasks.getProject(task.projectId)?.strictPlanning === "on";
    if (frozen && !input.editKind)
      throw new PlanError("plan_frozen", `${task.key} plan is frozen since the approval of v${approvedFrom}. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v${approvedFrom}) or --kind scope (a new or changed part; the owner re-confirms the Recap before the review).`);
    // A scope change is saved; the Recap must then be confirmed again, after it, before the plan goes to review.
    const scopeChange = frozen && input.editKind === "scope";
    const defectOf = frozen && !scopeChange ? approvedFrom : null;
    if (!current) {
      if (input.baseVersion !== 0)
        throw new PlanError("plan_conflict", `${task.key} has no plan yet, so the base version must be 0 (you passed ${input.baseVersion})`);
      if (input.op !== "replace")
        throw new PlanError("plan_invalid", `${task.key} has no plan to edit; create it first with \`bb work-board plan set ${task.key} --base-version 0\``);
    } else if (input.baseVersion !== current.version) {
      throw new PlanError(
        "plan_conflict",
        `The plan changed: current version is v${current.version}, but you edited from v${input.baseVersion}. Re-read it with \`bb work-board plan show ${task.key}\`, reapply your change and pass --base-version ${current.version}.`,
      );
    }

    let body: string;
    let op: PlanOp = input.op;
    let target: string | null = null;
    try {
      if (input.op === "replace") {
        body = input.body;
        if (!current) op = "create";
      } else if (input.op === "section") {
        body = replaceSection(current!.body, input.section, input.body);
        target = input.section.trim();
      } else if (input.op === "fragment") {
        body = replaceFragment(current!.body, input.find, input.replace);
        target = input.find.length > 200 ? `${input.find.slice(0, 200)}…` : input.find;
      } else {
        const source = versionRow(input.taskId, input.restoreVersion);
        if (!source) throw new PlanEditError(`Plan version ${input.restoreVersion} does not exist; the current version is v${current!.version}`);
        body = source.body;
        target = `v${input.restoreVersion}`;
      }
      assertPlanText(body, input.summary);
    } catch (error) {
      if (error instanceof PlanEditError) throw new PlanError("plan_invalid", error.message);
      throw error;
    }
    assertNoSecrets(body, "plan");
    assertNoSecrets(input.summary, "plan summary");
    assertNoSecrets(target ?? undefined, "plan target");
    if (current && body === current.body) throw new PlanError("plan_no_change", "No change: the plan already has exactly this content");

    const summary = input.summary.trim();
    const { added, removed } = countPlanChanges(current?.body ?? "", body);
    const version = (current?.version ?? 0) + 1;
    // Every state but draft goes back to draft: a review, a request for changes or an approval belongs to one version only.
    const resetState = current && current.state !== "draft";
    const state: PlanState = resetState ? "draft" : (current?.state ?? "draft");
    const createdAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO task_plan_versions (task_id, version, body, base_version, op, target, summary, author_kind, author_thread, author_name, added, removed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.taskId, version, body, input.baseVersion, op, target, summary, by.kind, by.threadId, by.name, added, removed, createdAt);
    db.prepare(
      `INSERT INTO task_plans (task_id, format, version, body, state, updated_at, author_kind, author_thread, author_name)
       VALUES (?, 'markdown', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id) DO UPDATE SET version = excluded.version, body = excluded.body, state = excluded.state,
         updated_at = excluded.updated_at, author_kind = excluded.author_kind, author_thread = excluded.author_thread, author_name = excluded.author_name`,
    ).run(input.taskId, version, body, state, createdAt, by.kind, by.threadId, by.name);
    // Every scope change restarts the re-confirmation of the Recap (the time of the latest one counts), and a changed recap text asks the owner afresh.
    if (scopeChange) db.prepare("UPDATE task_plans SET scope_changed_at = ? WHERE task_id = ?").run(createdAt, input.taskId);
    if (current && recapHash(body) !== recapHash(current.body)) db.prepare("UPDATE task_plans SET recap_requested_version = NULL, recap_requested_by = NULL WHERE task_id = ?").run(input.taskId);
    syncPlanDebt(db, input.taskId);

    closePendingReview(db, input.taskId, "superseded", by.name);
    const kind = {
      create: "new plan",
      replace: "full rewrite",
      section: `section "${target}"`,
      fragment: "fragment",
      restore: `restored from ${target}`,
    }[op];
    comment(
      input.taskId,
      by,
      [`Plan v${version} by ${by.name}: ${summary}`, kind, ...(defectOf === null ? [] : [`defect fix of approved v${defectOf}`]), ...(scopeChange ? [`scope change of approved v${approvedFrom}`] : []), `+${added} −${removed} lines`, ...(resetState ? [`state ${current!.state} → draft`] : [])].join(" · "),
    );
    // The first version of a plan moves a Backlog or Todo card into the planning status, in this same write. A card that is
    // further along, closed or archived stays; so does one whose target is not valid now or is gated.
    let movedTo: { status: string; label: string } | null = null;
    const project = !current && !task.archivedAt ? tasks.getProject(task.projectId) : undefined;
    const planning = project && planningOn(project) ? planningStatusOf(project) : null;
    // A closed card never moves, even when the owner mapped Done to Backlog or Todo; a card already there is not "moved".
    if (planning && project && isNotStarted(project, task.status) && task.status !== planning && !isClosedStatus(project, task.status) && !tasks.planGate(task, planning)) {
      tasks.updateTask(task.id, { status: planning, statusLog: { by: "Work Board", cause: "plan v1 written" } });
      movedTo = { status: planning, label: statusLabel(planning, project!.statuses) };
    }
    return { plan: headOf(planRow(input.taskId)!), version: versionOf(versionRow(input.taskId, version)!), movedTo, defectFixOf: defectOf, scopeFrom: scopeChange ? { approved: approvedFrom! } : null };
  });

  function changeState(taskId: string, state: PlanState, by: PlanAuthor, text: string) {
    const row = planRow(taskId)!;
    const updatedAt = new Date().toISOString();
    db.prepare("UPDATE task_plans SET state = ?, updated_at = ? WHERE task_id = ?").run(state, updatedAt, taskId);
    syncPlanDebt(db, taskId);
    comment(taskId, by, `Plan v${row.version} ${text} by ${by.name}`);
    return { plan: headOf(planRow(taskId)!), version: null };
  }

  /** Opens a review attempt: the head names the reviewer and the version under review, and the history gets a row. */
  function startReview(taskId: string, version: number, reviewerThread: string | null, by: PlanAuthor, dedicated = false) {
    const now = new Date().toISOString();
    db.prepare("UPDATE task_plans SET state = 'in_review', updated_at = ?, reviewer_kind = ?, reviewer_thread = ?, review_version = ? WHERE task_id = ?").run(
      now,
      reviewerThread ? "thread" : "owner",
      reviewerThread,
      version,
      taskId,
    );
    db.prepare(
      "INSERT INTO task_plan_reviews (task_id, version, reviewer_kind, reviewer_thread, submitted_by_thread, submitted_at, outcome, dedicated_reviewer) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
    ).run(taskId, version, reviewerThread ? "thread" : "owner", reviewerThread, by.threadId, now, reviewerThread && dedicated ? 1 : 0);
  }

  /**
   * The author submits the plan to a reviewer: a reviewer thread, or null for the owner. A repeat to the same reviewer
   * changes nothing (`resent`: the caller only wakes the reviewer again); another reviewer takes the review over.
   * `unusable` says why the reviewer thread cannot be used (archived, deleted); it refuses a new or reassigned review.
   */
  const submit = db.transaction((taskId: string, by: PlanAuthor, reviewerThread: string | null, unusable: string | null = null, defaultedFrom: { kind: "owner" | "thread"; threadId: string | null } | null = null, dedicated = false) => {
    const task = requireEditable(taskId);
    const row = planRow(taskId);
    // A bare resubmit chose the latest attempt's reviewer before an asynchronous lookup; that choice must still hold now.
    if (defaultedFrom) {
      const now = db.prepare<[string], ReviewRow>("SELECT * FROM task_plan_reviews WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(taskId);
      if (now?.reviewer_kind !== defaultedFrom.kind || (now?.reviewer_thread ?? null) !== defaultedFrom.threadId)
        throw new PlanError("plan_conflict", `The reviewer of ${task.key} changed while you resubmitted; run \`plan submit\` again to send it to the current reviewer`);
    }
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan to submit; create it with \`bb work-board plan set ${task.key} --base-version 0\``);
    const refused = submitRefusal(db, task.key, taskId);
    if (refused) throw new PlanError("plan_state", refused);
    // The Recap gate: until the plan has been approved once, and again while a scope change since the approval is pending.
    if (tasks.getProject(task.projectId)?.strictPlanning === "on") {
      const unconfirmed = recapRefusal(row, task.key);
      // A plan never approved also passes with a confirmed understanding question of release 0.126.0, and needs no Recap for that.
      if (unconfirmed && !(row.first_approved_version === null && legacySpecConfirmed(db, taskId))) throw new PlanError("recap_unconfirmed", unconfirmed);
    }
    if (row.state === "approved") throw new PlanError("plan_state", `Plan v${row.version} is already approved; a new version returns it to draft`);
    if (row.state === "changes_requested")
      throw new PlanError("plan_state", `Plan v${row.version} has changes requested; revise it and save a new version (\`bb work-board plan edit ${task.key} … --base-version ${row.version}\`), then submit again`);
    if (reviewerThread) {
      const wrote = db.prepare("SELECT 1 AS found FROM task_plan_versions WHERE task_id = ? AND author_thread = ? LIMIT 1").get(taskId, reviewerThread);
      if (wrote || reviewerThread === by.threadId) throw new PlanError("plan_invalid", `${reviewerThread} wrote or submitted this plan; the reviewer must be another thread (or the owner, when the user asked to approve it)`);
    }
    const kind = reviewerThread ? "thread" : "owner";
    if (row.state === "in_review" && (row.reviewer_kind ?? "owner") === kind && row.reviewer_thread === reviewerThread)
      return { plan: headOf(row), version: null, outcome: "resent" as const };
    if (unusable) throw new PlanError("plan_invalid", unusable);
    const label = reviewerThread ?? "the owner";
    const reassigned = row.state === "in_review";
    if (reassigned) closePendingReview(db, taskId, "reassigned", by.name);
    startReview(taskId, row.version, reviewerThread, by, dedicated);
    comment(taskId, by, reassigned ? `Plan: review of v${row.version} reassigned to ${label}` : `Plan v${row.version} submitted for review by ${label}`);
    return { plan: headOf(planRow(taskId)!), version: null, outcome: reassigned ? ("reassigned" as const) : ("submitted" as const) };
  });

  /** Owner decisions on the plan; a repeated state is a no-op. */
  const setState = db.transaction((taskId: string, state: "in_review" | "approved" | "changes_requested", by: PlanAuthor) => {
    const task = requireEditable(taskId);
    const row = planRow(taskId);
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan`);
    // A repeat of `in_review` is refused like a submit while a decision is open, so it never reports a paused review as fine.
    if (state === "in_review") {
      const refused = submitRefusal(db, task.key, taskId);
      if (refused) throw new PlanError("plan_state", refused);
    }
    if (row.state === state) return { plan: headOf(row), version: null, changed: false };
    // The same rules as `submit` and `approvePlan`, checked before any history write or delivery: a review is bound to a
    // version, so a plan that was decided needs a new version before it goes back to review, and unsent drafts block an approval.
    if (state === "in_review" && row.state !== "draft")
      throw new PlanError("plan_state", `Plan v${row.version} is ${row.state.replace("_", " ")}; save a new version before it goes back to review`);
    if (state === "approved") {
      const drafts = db.prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM task_plan_notes WHERE task_id = ? AND state = 'draft' AND author_kind = 'person'").get(taskId)!.count;
      if (drafts > 0) throw new PlanError("plan_state", `${task.key} has ${drafts} draft note${drafts === 1 ? "" : "s"} not sent yet; send them as feedback or delete them before approving`);
    }
    const text = { in_review: "submitted for review", approved: "approved", changes_requested: "changes requested" }[state];
    if (state === "in_review") startReview(taskId, row.version, null, by);
    else closePendingReview(db, taskId, state, by.name);
    if (state === "approved") db.prepare("UPDATE task_plans SET approved_version = ?, approved_at = ?, scope_changed_at = NULL, recap_requested_version = NULL, recap_requested_by = NULL, first_approved_version = COALESCE(first_approved_version, ?) WHERE task_id = ?").run(row.version, new Date().toISOString(), row.version, taskId);
    return { ...changeState(taskId, state, by, text), changed: true };
  });

  /**
   * The owner confirms the Recap of the current version. Refused for an agent, for a version that is not current and for a plan with no
   * Recap section. A repeat of a confirmation that still holds changes nothing. Returns the thread whose submit asked for it, if any.
   */
  const confirmRecap = db.transaction((taskId: string, version: number, by: PlanAuthor) => {
    const task = requireEditable(taskId);
    if (by.kind !== "person") throw new PlanError("plan_invalid", `${task.key}: only the owner confirms the Recap, in the Plan card`);
    const row = planRow(taskId);
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan`);
    if (row.version !== version) throw new PlanError("plan_conflict", `The plan changed: current version is v${row.version}, but you confirmed the Recap of v${version}. Read the new version and confirm again.`);
    const hash = recapHash(row.body);
    if (hash === null) throw new PlanError("plan_invalid", `${task.key} plan v${row.version} has no Recap section to confirm`);
    if (recapConfirmed(row)) return { plan: headOf(row), requestedBy: null, taskKey: task.key, changed: false };
    const now = new Date().toISOString();
    db.prepare("UPDATE task_plans SET recap_confirmed_hash = ?, recap_confirmed_version = ?, recap_confirmed_at = ?, recap_confirmed_by = ?, recap_first_confirmed_at = COALESCE(recap_first_confirmed_at, ?), recap_requested_version = NULL, recap_requested_by = NULL WHERE task_id = ?").run(hash, row.version, now, by.name, now, taskId);
    comment(taskId, by, `Recap of plan v${row.version} confirmed by ${by.name}`);
    return { plan: headOf(planRow(taskId)!), requestedBy: row.recap_requested_version === null ? null : (row.recap_requested_by ?? null), taskKey: task.key, changed: true };
  });

  /** A refused submit asked the owner to confirm the Recap: the card waits on the owner until it is confirmed, and the submitter is told then. */
  function requestRecap(taskId: string, byThread: string | null): boolean {
    const row = planRow(taskId);
    if (!row || recapHash(row.body) === null || recapConfirmed(row)) return false;
    db.prepare("UPDATE task_plans SET recap_requested_version = ?, recap_requested_by = ? WHERE task_id = ?").run(row.version, byThread, taskId);
    return true;
  }

  /** Review attempts without the planning check, for export and import. */
  const captureReviews = (taskId: string): PlanReview[] => db.prepare<[string], ReviewRow>("SELECT * FROM task_plan_reviews WHERE task_id = ? ORDER BY id").all(taskId).map(reviewOf);
  const listReviews = (taskId: string): PlanReview[] => {
    requireTask(taskId);
    return captureReviews(taskId);
  };

  /** The non-blocking plan line for executors of a card; null when planning is off or the plan is approved. */
  function advisoryFor(task: { id: string; projectId: string; type: string }): string | null {
    const project = tasks.getProject(task.projectId);
    if (!project || !planningOn(project)) return null;
    return planAdvisory(head(task.id), planningRequired(project) && task.type !== "epic");
  }

  /** The thread of the newest agent-written version: the session that is expected to react to a review. */
  function latestAgentThread(taskId: string): string | null {
    return (
      db
        .prepare<[string], { author_thread: string }>(
          "SELECT author_thread FROM task_plan_versions WHERE task_id = ? AND author_kind = 'agent' AND author_thread IS NOT NULL ORDER BY version DESC LIMIT 1",
        )
        .get(taskId)?.author_thread ?? null
    );
  }

  /**
   * The threads a review result of `version` goes to. The actor is the session that submitted that version's latest attempt, or the
   * agent that wrote the version when there is no attempt or it was submitted without a thread; the copy is the other
   * one, for information. Never the task's worker thread.
   */
  function resultRecipients(taskId: string, version: number, attemptId?: number): { actor: string | null; copy: string | null } {
    const written = versionRow(taskId, version);
    const author = written?.author_kind === "agent" ? written.author_thread : null;
    // The attempt of the decided version only: a later draft that was never submitted has no submitter yet.
    // With `attemptId` the submitter is read from that very attempt, so a same-version row of another reviewer cannot take it over.
    const latest = attemptId === undefined
      ? db.prepare<[string, number], { submitted_by_thread: string | null }>("SELECT submitted_by_thread FROM task_plan_reviews WHERE task_id = ? AND version = ? ORDER BY id DESC LIMIT 1").get(taskId, version)
      : db.prepare<[string, number], { submitted_by_thread: string | null }>("SELECT submitted_by_thread FROM task_plan_reviews WHERE task_id = ? AND id = ?").get(taskId, attemptId);
    const submitter = latest?.submitted_by_thread ?? null;
    return submitter ? { actor: submitter, copy: author !== submitter ? author : null } : { actor: author, copy: null };
  }

  /** The newest version this reviewer thread itself decided on (asked for changes or approved), for the wake of a resubmission. */
  function lastDecidedVersion(taskId: string, reviewerThread: string): number | null {
    return (
      db
        .prepare<[string, string, string], { version: number | null }>(
          "SELECT MAX(version) AS version FROM task_plan_reviews WHERE task_id = ? AND reviewer_thread = ? AND decided_by = ? AND outcome IN ('changes_requested', 'approved')",
        )
        .get(taskId, reviewerThread, reviewerThread)?.version ?? null
    );
  }

  /** Line diff between two versions; version 0 is the empty plan. Defaults: previous version → current. */
  function diff(taskId: string, from?: number, to?: number): PlanDiff & { from: number; to: number } {
    const task = requireTask(taskId);
    const row = planRow(taskId);
    if (!row) throw new Error(`${task.key} has no plan`);
    const target = to ?? row.version;
    const source = from ?? Math.max(0, target - 1);
    const body = (version: number) => {
      if (version === 0) return "";
      const found = versionRow(taskId, version);
      if (!found) throw new Error(`Plan version ${version} does not exist; the current version is ${row.version}`);
      return found.body;
    };
    return { from: source, to: target, ...diffPlanBodies(body(source), body(target), { from: `${task.key} plan v${source}`, to: `${task.key} plan v${target}` }) };
  }

  /** Every plan of a project in two statements, for export. */
  function captureProject(projectId: string): Map<string, CapturedPlan> {
    const plans = db
      .prepare<[string], PlanRow>("SELECT p.* FROM task_plans p JOIN tasks t ON t.id = p.task_id WHERE t.project_id = ?")
      .all(projectId);
    const versions = new Map<string, VersionRow[]>();
    for (const row of db
      .prepare<[string], VersionRow>("SELECT v.* FROM task_plan_versions v JOIN tasks t ON t.id = v.task_id WHERE t.project_id = ? ORDER BY v.task_id, v.version")
      .all(projectId)) {
      const list = versions.get(row.task_id) ?? [];
      list.push(row);
      versions.set(row.task_id, list);
    }
    return new Map(plans.map((row) => [row.task_id, capturedOf(row, versions.get(row.task_id) ?? [])]));
  }

  function capture(taskId: string): CapturedPlan | null {
    const row = planRow(taskId);
    if (!row) return null;
    return capturedOf(row, db.prepare<[string], VersionRow>("SELECT * FROM task_plan_versions WHERE task_id = ? ORDER BY version").all(taskId));
  }

  /** Replaces a task's plan and history with an imported one (or removes it). */
  function restore(taskId: string, plan: CapturedPlan | null): void {
    db.prepare("DELETE FROM task_plan_versions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_plans WHERE task_id = ?").run(taskId);
    if (!plan) { syncPlanDebt(db, taskId); return; }
    const insertVersion = db.prepare(
      `INSERT INTO task_plan_versions (task_id, version, body, base_version, op, target, summary, author_kind, author_thread, author_name, added, removed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const v of plan.versions)
      insertVersion.run(taskId, v.version, v.body, v.baseVersion, v.op, v.target, v.summary, v.author.kind, v.author.threadId, v.author.name, v.added, v.removed, v.createdAt);
    db.prepare(
      `INSERT INTO task_plans (task_id, format, version, body, state, updated_at, author_kind, author_thread, author_name, reviewer_kind, reviewer_thread, review_version, approved_version, approved_at, first_approved_version, scope_changed_at, recap_confirmed_hash, recap_confirmed_version, recap_confirmed_at, recap_confirmed_by, recap_first_confirmed_at, recap_requested_version, recap_requested_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(taskId, plan.format, plan.version, plan.body, plan.state, plan.updatedAt, plan.updatedBy.kind, plan.updatedBy.threadId, plan.updatedBy.name, plan.reviewer.kind, plan.reviewer.threadId, plan.reviewVersion, plan.approvedVersion, plan.approvedAt, plan.firstApprovedVersion, plan.scopeChangedAt, plan.recapConfirmedHash, plan.recapConfirmedVersion, plan.recapConfirmedAt, plan.recapConfirmedBy, plan.recapFirstConfirmedAt, plan.recapRequestedVersion, plan.recapRequestedBy);
    syncPlanDebt(db, taskId);
  }

  /** Every review attempt of a project in one statement, for export. */
  function captureReviewsProject(projectId: string): Map<string, PlanReview[]> {
    const result = new Map<string, PlanReview[]>();
    for (const row of db
      .prepare<[string], ReviewRow>("SELECT r.* FROM task_plan_reviews r JOIN tasks t ON t.id = r.task_id WHERE t.project_id = ? ORDER BY r.task_id, r.id")
      .all(projectId)) {
      const list = result.get(row.task_id) ?? [];
      list.push(reviewOf(row));
      result.set(row.task_id, list);
    }
    return result;
  }

  /** Replaces a task's review history with an imported one. */
  function restoreReviews(taskId: string, reviews: readonly PlanReview[]): void {
    db.prepare("DELETE FROM task_plan_reviews WHERE task_id = ?").run(taskId);
    const insert = db.prepare(
      "INSERT INTO task_plan_reviews (task_id, version, reviewer_kind, reviewer_thread, submitted_by_thread, submitted_at, outcome, decided_at, decided_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of reviews) insert.run(taskId, r.version, r.reviewer.kind, r.reviewer.threadId, r.submittedByThread, r.submittedAt, r.outcome, r.decidedAt, r.decidedBy);
  }

  /** Whether the plan's review is paused on an open owner decision; derived from the live decisions. */
  const paused = (taskId: string): boolean => isPaused(db, taskId);

  return { head, get, paused, listVersions, save, submit, setState, confirmRecap, requestRecap, listReviews, captureReviews, advisoryFor, resultRecipients, lastDecidedVersion, diff, latestAgentThread, capture, captureProject, restore, captureReviewsProject, restoreReviews };
}

export type PlanStore = ReturnType<typeof createPlanStore>;
