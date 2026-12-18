import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { removeExemption } from "../plan-exemption/record";
import type { TasksStore } from "../db";
import { RECAP_MAX_BYTES, type PlanAuthor, type PlanRecap, type PlanReview, type PlanVersion, type SaveTaskPlanInput, type TaskPlanHead } from "../shared/contract";
import { assertNoSecrets } from "../shared/secret-guard.js";
import { recapNotesHistoryText } from "../shared/recap-notes";
import type { RecapNoteStore } from "./recap-notes";
import { isNotStarted } from "../shared/status-roles";
import { isClosedStatus, planningStatusOf } from "../shared/workflow-policy";
import { statusLabel } from "../shared/statuses.js";
import { planningOffMessage, planningOn, planningRequired } from "../shared/project-settings";
import { isPaused, pausedOnOracle, submitRefusal } from "./pause";
import { refreshIterationQuestionCopy } from "./iteration-question-copy";
import type { OracleSnapshot } from "../structured/oracle";
import { PLAN_MECHANICAL_HINT, refusePlanIteration, ensurePlanIterationHold } from "./iteration-limit";
import { syncPlanDebt } from "../plan-debt/store";
import { supersedeForScope } from "../staffing/store";
import { countPlanChanges, diffPlanBodies, type PlanDiff } from "../shared/plan-diff";
import { recapRewriteWarning } from "./recap-rewrite-warning";
import {
  applyPlanEdits,
  assertPlanText,
  PlanEditError,
  planAdvisory,
  replaceFragment,
  replaceSection,
  type PlanOp,
  type PlanState,
} from "../shared/plan";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type PlanErrorCode = "planning_off" | "plan_conflict" | "plan_no_change" | "plan_invalid" | "plan_archived" | "plan_state" | "secret_detected" | "plan_frozen" | "plan_iteration_limit" | "stale_recap";

/** The last check of a review entry, run inside its transaction on the stored plan; it throws a PlanError to refuse. */
export type ReviewGuard = (plan: { version: number; state: PlanState }, task: { projectId: string; key: string }) => void;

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
  recap_body: string | null;
  recap_revision: number;
  recap_updated_at: string | null;
  recap_updated_by: string | null;
  recap_ack_revision: number | null;
  recap_ack_body: string | null;
  recap_ack_at: string | null;
  recap_ack_by: string | null;
  recap_first_ack_at: string | null;
  recap_gate_approved_revision: number | null;
  recap_gate_approved_at: string | null;
  recap_gate_approved_by: string | null;
  recap_refresh_required: number;
  recap_changes_revision: number | null;
  recap_changes_comment: string | null;
  recap_changes_at: string | null;
  recap_changes_by: string | null;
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

/** One task's plan as stored in an export: the current plan plus every version with its body, and the Recap field with its acknowledgement. */
export interface CapturedPlan extends Omit<TaskPlanHead, "taskId" | "recap"> {
  body: string;
  recapBody: string | null;
  recapRevision: number;
  recapUpdatedAt: string | null;
  recapUpdatedBy: string | null;
  recapAckRevision: number | null;
  /** v35: the text of the acknowledged revision, null when it is not held. */
  recapBaselineBody: string | null;
  recapAckAt: string | null;
  recapAckBy: string | null;
  recapFirstAckAt: string | null;
  /** v34: the revision the owner explicitly approved while the Recap gate was on, the refresh a scope edit owes the Recap, and a request for changes to one revision. */
  recapGateApprovedRevision: number | null;
  recapGateApprovedAt: string | null;
  recapGateApprovedBy: string | null;
  recapRefreshRequired: boolean;
  recapChangesRevision: number | null;
  recapChangesComment: string | null;
  recapChangesAt: string | null;
  recapChangesBy: string | null;
  versions: Array<PlanVersion & { body: string }>;
}

/** Whether a captured plan carries any Recap gate fact: an explicit Approve, a refresh owed, or a request for changes. Only such a plan needs archive v34. */
export const hasGateFacts = (plan: CapturedPlan | undefined | null): boolean =>
  Boolean(plan && (plan.recapGateApprovedRevision !== null || plan.recapRefreshRequired || plan.recapChangesRevision !== null));
/**
 * The plan as an archive record: the v34 fields only when the archive carries them and this plan has some, the v35 baseline only when the archive
 * is v35 (`baselines`), so every older snapshot stays byte-identical.
 */
export function archivePlanOf(plan: CapturedPlan | undefined, v34: boolean, baselines = false): CapturedPlanRecord | null {
  if (!plan) return null;
  const { recapGateApprovedRevision, recapGateApprovedAt, recapGateApprovedBy, recapRefreshRequired, recapChangesRevision, recapChangesComment, recapChangesAt, recapChangesBy, recapBaselineBody, ...rest } = plan;
  const gate = v34 && hasGateFacts(plan) ? { recapGateApprovedRevision, recapGateApprovedAt, recapGateApprovedBy, recapRefreshRequired, recapChangesRevision, recapChangesComment, recapChangesAt, recapChangesBy } : {};
  return { ...rest, ...gate, ...(baselines ? { recapBaselineBody } : {}) };
}
export type CapturedPlanRecord = Omit<CapturedPlan, "recapGateApprovedRevision" | "recapGateApprovedAt" | "recapGateApprovedBy" | "recapRefreshRequired" | "recapChangesRevision" | "recapChangesComment" | "recapChangesAt" | "recapChangesBy" | "recapBaselineBody"> & Partial<CapturedPlan>;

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
/** The acknowledged Recap text, only while its exact non-empty text is held for the stored acknowledged revision; otherwise there is no baseline. */
const heldBaseline = (row: Pick<PlanRow, "recap_ack_revision" | "recap_ack_body">): string | null =>
  row.recap_ack_revision !== null && row.recap_ack_body?.trim() ? row.recap_ack_body : null;
/** The Recap of a plan as the owner and the agents see it, in a project with strict planning. A cleared Recap has no body and nothing to read. */
function recapOf(row: PlanRow, gateOn: boolean): PlanRecap {
  const body = row.recap_body?.trim() ? row.recap_body : null;
  const acknowledged = body !== null && row.recap_ack_revision === row.recap_revision;
  const objected = body !== null && row.recap_changes_revision === row.recap_revision;
  // With the gate on only an explicit Approve counts (an acknowledgement from before the switch does not), and not while the Recap is owed a refresh. The plan's own review state is not part of it: a defect fix keeps the owner's decision.
  const approved = body !== null && !objected && (gateOn ? row.recap_gate_approved_revision === row.recap_revision && row.recap_refresh_required === 0 : acknowledged);
  const baseline = heldBaseline(row);
  return {
    body,
    revision: row.recap_revision,
    baselineRevision: baseline ? row.recap_ack_revision : null,
    baselineBody: baseline,
    updatedAt: row.recap_updated_at,
    updatedBy: row.recap_updated_by,
    acknowledged,
    acknowledgedAt: row.recap_ack_at,
    acknowledgedBy: row.recap_ack_by,
    firstAcknowledgedAt: row.recap_first_ack_at,
    // The owner is waited on while the current revision has neither his Approve nor an objection (the same rule as the board's SQL, db/waiting-on-owner.ts).
    waiting: row.approved_version !== null && body !== null && !objected && (gateOn ? row.recap_gate_approved_revision !== row.recap_revision && row.state === "approved" && row.recap_refresh_required === 0 : !acknowledged),
    approvalRequired: gateOn,
    approved,
    gateApprovedRevision: row.recap_gate_approved_revision,
    refreshRequired: row.recap_refresh_required === 1,
    changesRequested: row.recap_changes_revision === null ? null : { revision: row.recap_changes_revision, comment: row.recap_changes_comment ?? "", at: row.recap_changes_at, by: row.recap_changes_by },
  };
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
  recapBody: row.recap_body,
  recapRevision: row.recap_revision,
  recapUpdatedAt: row.recap_updated_at,
  recapUpdatedBy: row.recap_updated_by,
  recapAckRevision: row.recap_ack_revision,
  recapBaselineBody: heldBaseline(row),
  recapAckAt: row.recap_ack_at,
  recapAckBy: row.recap_ack_by,
  recapFirstAckAt: row.recap_first_ack_at,
  recapGateApprovedRevision: row.recap_gate_approved_revision,
  recapGateApprovedAt: row.recap_gate_approved_at,
  recapGateApprovedBy: row.recap_gate_approved_by,
  recapRefreshRequired: row.recap_refresh_required === 1,
  recapChangesRevision: row.recap_changes_revision,
  recapChangesComment: row.recap_changes_comment,
  recapChangesAt: row.recap_changes_at,
  recapChangesBy: row.recap_changes_by,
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

export function createPlanStore(db: Database, tasks: TasksStore, recapNotes?: RecapNoteStore) {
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
    const project = task && tasks.getProject(task.projectId);
    return project?.overview === "on" ? recapOf(row, project.requireRecapApproval === "on") : null;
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
    return { ...headOf(row), paused: isPaused(db, taskId), ...(isPaused(db, taskId) && pausedOnOracle(db, taskId) ? { pausedOnOracle: true } : {}), requested: { ...versionOf(source), body: source.body } };
  }

  function listVersions(taskId: string) {
    requireTask(taskId);
    const rows = db
      .prepare<[string], VersionRow>("SELECT * FROM task_plan_versions WHERE task_id = ? ORDER BY version")
      .all(taskId);
    return { plan: head(taskId), versions: rows.map(versionOf) };
  }

  const saveAttempt = db.transaction((input: SaveTaskPlanInput, snapshots?: OracleSnapshot[]) => {
    const task = requireEditable(input.taskId);
    const current = planRow(input.taskId);
    const by = input.author;
    // A plan approved in a project with strict planning is frozen for agents, which declare each change as a defect fix or a scope change.
    const approvedFrom = current?.approved_version ?? null;
    const projectSettings = tasks.getProject(task.projectId);
    const frozen = approvedFrom !== null && by.kind === "agent" && projectSettings?.planFreeze === "on";
    if (frozen && !input.editKind)
      throw new PlanError("plan_frozen", `${task.key} plan is frozen since the approval of v${approvedFrom}. Declare the change: --kind defect (a fix inside the approved scope; it goes back to review as the diff from v${approvedFrom}) or --kind scope (a new or changed part; it gets a full review and an updated Overview). ${PLAN_MECHANICAL_HINT}`);
    // A scope change is saved: the next review is a full one, and the lead updates the Recap after the approval.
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
    // A batch is stored as a rewrite: the history shows the whole diff, not the edits.
    let op: PlanOp = input.op === "batch" ? "replace" : input.op;
    let target: string | null = null;
    try {
      if (input.op === "replace") {
        body = input.body;
        if (!current) op = "create";
      } else if (input.op === "section") {
        body = replaceSection(current!.body, input.section, input.body);
        target = input.section.trim();
      } else if (input.op === "batch") {
        // The edits are guarded before they run, so no error can echo an unguarded draft field; the result is saved as a rewrite.
        input.edits.forEach((edit, index) => Object.values(edit).forEach((text) => assertNoSecrets(text, `plan edit ${index + 1}`)));
        body = applyPlanEdits(current!.body, input.edits);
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

    if (by.kind === "agent" && current) {
      const iterationError = refusePlanIteration(db, tasks, task, current, by.threadId, snapshots);
      if (iterationError) return { iterationError, taskId: task.id };
    }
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
    // The first saved plan ends the fast path: the record goes with the plan, in this same write (a failed save never reaches here).
    const exemption = current ? null : removeExemption(db, input.taskId);
    if (exemption) comment(input.taskId, by, `Plan exemption cleared: the first plan (v1) was saved (recorded by @thread:${exemption.byThreadId}: ${exemption.reason})`);
    // Every scope change moves scope_changed_at to the latest one.
    // It also owes the Recap a refresh, whatever the Recap gate's switch says: the existing text cannot approve the changed scope after the critic approves it.
    if (scopeChange) {
      db.prepare("UPDATE task_plans SET scope_changed_at = ?, recap_refresh_required = 1 WHERE task_id = ?").run(createdAt, input.taskId);
      // A changed scope ends the staffing round of the old scope (a defect fix does not).
      supersedeForScope(db, input.taskId);
    }
    if (approvedFrom !== null && projectSettings?.overview === "on" && projectSettings.planFreeze !== "on") {
      db.prepare("UPDATE task_plans SET recap_refresh_required = 1 WHERE task_id = ?").run(input.taskId);
    }
    syncPlanDebt(db, input.taskId);
    if (current) refreshIterationQuestionCopy(db, { taskId: input.taskId }, snapshots);

    closePendingReview(db, input.taskId, "superseded", by.name);
    const kind = {
      create: "new plan",
      replace: input.op === "batch" ? `batch edit (${input.edits.length} edits)` : "full rewrite",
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

  function save(input: SaveTaskPlanInput) {
    const result = saveAttempt(input);
    if (result.iterationError !== undefined) throw new PlanError("plan_iteration_limit", result.iterationError);
    return result;
  }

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
  /** The refusals of a submit that need no write. A resend returns early: it changes nothing, and its reviewer needs no further check. */
  function checkSubmit(taskId: string, by: PlanAuthor, reviewerThread: string | null, unusable: string | null, defaultedFrom: { kind: "owner" | "thread"; threadId: string | null } | null) {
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
    if (row.state === "approved") throw new PlanError("plan_state", `Plan v${row.version} is already approved; a new version returns it to draft`);
    if (row.state === "changes_requested")
      throw new PlanError("plan_state", `Plan v${row.version} has changes requested; revise it and save a new version (\`bb work-board plan edit ${task.key} … --base-version ${row.version}\`), then submit again`);
    if (reviewerThread) {
      const wrote = db.prepare("SELECT 1 AS found FROM task_plan_versions WHERE task_id = ? AND author_thread = ? LIMIT 1").get(taskId, reviewerThread);
      if (wrote || reviewerThread === by.threadId) throw new PlanError("plan_invalid", `${reviewerThread} wrote or submitted this plan; the reviewer must be another thread (or the owner, when the user asked to approve it)`);
    }
    const kind = reviewerThread ? "thread" : "owner";
    const resent = row.state === "in_review" && (row.reviewer_kind ?? "owner") === kind && row.reviewer_thread === reviewerThread;
    if (!resent && unusable) throw new PlanError("plan_invalid", unusable);
    return { task, row, resent };
  }

  /**
   * The author submits the plan to a reviewer: a reviewer thread, or null for the owner. A repeat to the same reviewer
   * changes nothing (`resent`: the caller only wakes the reviewer again); another reviewer takes the review over.
   * `unusable` says why the reviewer thread cannot be used (archived, deleted); it refuses a new or reassigned review.
   * `guard` runs in the transaction, after those refusals and before any write: it is the last word of a validation done before.
   */
  const submit = db.transaction((taskId: string, by: PlanAuthor, reviewerThread: string | null, unusable: string | null = null, defaultedFrom: { kind: "owner" | "thread"; threadId: string | null } | null = null, dedicated = false, guard?: ReviewGuard) => {
    const { task, row, resent } = checkSubmit(taskId, by, reviewerThread, unusable, defaultedFrom);
    guard?.(row, task);
    if (resent) return { plan: headOf(row), version: null, outcome: "resent" as const };
    const label = reviewerThread ?? "the owner";
    const reassigned = row.state === "in_review";
    if (reassigned) closePendingReview(db, taskId, "reassigned", by.name);
    startReview(taskId, row.version, reviewerThread, by, dedicated);
    comment(taskId, by, reassigned ? `Plan: review of v${row.version} reassigned to ${label}` : `Plan v${row.version} submitted for review by ${label}`);
    return { plan: headOf(planRow(taskId)!), version: null, outcome: reassigned ? ("reassigned" as const) : ("submitted" as const) };
  });
  /** The refusals a submit would give, without writing. */
  const submitPreflight = (taskId: string, by: PlanAuthor, reviewerThread: string | null, unusable: string | null, defaultedFrom: { kind: "owner" | "thread"; threadId: string | null } | null) => {
    checkSubmit(taskId, by, reviewerThread, unusable, defaultedFrom);
  };

  /** The refusals of an owner state change that need no write; `noop` is a repeat of the current state. */
  function checkSetState(taskId: string, state: "in_review" | "approved" | "changes_requested") {
    const task = requireEditable(taskId);
    const row = planRow(taskId);
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan`);
    // A repeat of `in_review` is refused like a submit while a decision is open, so it never reports a paused review as fine.
    if (state === "in_review") {
      const refused = submitRefusal(db, task.key, taskId);
      if (refused) throw new PlanError("plan_state", refused);
    }
    if (row.state === state) return { task, row, noop: true };
    // The same rules as `submit` and `approvePlan`, checked before any history write or delivery: a review is bound to a
    // version, so a plan that was decided needs a new version before it goes back to review, and unsent drafts block an approval.
    if (state === "in_review" && row.state !== "draft")
      throw new PlanError("plan_state", `Plan v${row.version} is ${row.state.replace("_", " ")}; save a new version before it goes back to review`);
    if (state === "approved") {
      const drafts = db.prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM task_plan_notes WHERE task_id = ? AND state = 'draft' AND author_kind = 'person'").get(taskId)!.count;
      if (drafts > 0) throw new PlanError("plan_state", `${task.key} has ${drafts} draft note${drafts === 1 ? "" : "s"} not sent yet; send them as feedback or delete them before approving`);
    }
    return { task, row, noop: false };
  }
  /** Whether this owner state is the entry into review, which the plan validator guards. */
  const entersReview = (state: string) => state === "in_review";
  const setStatePreflight = (taskId: string, state: "in_review" | "approved" | "changes_requested") => ({ noop: checkSetState(taskId, state).noop });

  /** Owner decisions on the plan; a repeated state is a no-op. `guard` runs for the entry into review, before any write. */
  const setState = db.transaction((taskId: string, state: "in_review" | "approved" | "changes_requested", by: PlanAuthor, guard?: ReviewGuard, snapshots?: OracleSnapshot[]) => {
    const { task, row, noop } = checkSetState(taskId, state);
    if (state === "in_review") guard?.(row, task);
    if (noop) return { plan: headOf(row), version: null, changed: false, scopeChanged: false };
    const text = { in_review: "submitted for review", approved: "approved", changes_requested: "changes requested" }[state];
    if (state === "in_review") startReview(taskId, row.version, null, by);
    else closePendingReview(db, taskId, state, by.name);
    if (state === "approved") db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(taskId);
    if (state === "approved") db.prepare("UPDATE task_plans SET approved_version = ?, approved_at = ?, scope_changed_at = NULL, first_approved_version = COALESCE(first_approved_version, ?) WHERE task_id = ?").run(row.version, new Date().toISOString(), row.version, taskId);
    if (state === "changes_requested") ensurePlanIterationHold(db, tasks, taskId, snapshots);
    // `scopeChanged`: this approval closes a scope change, so its message also asks the lead to update the Recap.
    return { ...changeState(taskId, state, by, text), changed: true, scopeChanged: state === "approved" && row.scope_changed_at !== null };
  });

  /**
   * Sets (`body`) or clears (null) the Recap field. It is a field of the plan, not of its body: no plan version, no base version, any plan state.
   * Every set and every clear is the next revision, never an older one, and the card gets a comment.
   */
  const setRecap = db.transaction((taskId: string, body: string | null, by: PlanAuthor) => {
    const task = requireEditable(taskId);
    const row = planRow(taskId);
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan yet; create it first with \`bb work-board plan set ${task.key} --base-version 0\``);
    const text = body === null ? null : body.trim();
    if (text === null) {
      if (!row.recap_body) throw new PlanError("plan_no_change", `${task.key} has no Overview to clear`);
    } else {
      if (!text) throw new PlanError("plan_invalid", `${task.key}: the Overview is empty; clear it with --clear`);
      const bytes = new TextEncoder().encode(text).length;
      if (bytes > RECAP_MAX_BYTES) throw new PlanError("plan_invalid", `The Overview is ${bytes} bytes; at most ${RECAP_MAX_BYTES / 1024} KB. Shorten it: what the owner gets and sees, what is out of scope, the assumptions`);
      assertNoSecrets(text, "recap");
    }
    const revision = row.recap_revision + 1;
    const baseline = heldBaseline(row);
    let rewriteWarning: ReturnType<typeof recapRewriteWarning>;
    if (text && baseline && row.recap_ack_revision !== null) {
      try {
        rewriteWarning = recapRewriteWarning(baseline, text, row.recap_ack_revision, revision);
      } catch {
        // The advisory must never prevent an otherwise valid Overview save.
      }
    }
    // A new Recap pays the refresh a scope edit owed; clearing it pays nothing (and blocks, as a missing Recap does).
    db.prepare("UPDATE task_plans SET recap_body = ?, recap_revision = ?, recap_updated_at = ?, recap_updated_by = ?, recap_refresh_required = CASE WHEN ? IS NULL THEN recap_refresh_required ELSE 0 END WHERE task_id = ?").run(text, revision, new Date().toISOString(), by.name, text, taskId);
    comment(taskId, by, text === null ? `Overview r${revision} cleared by ${by.name}` : `Overview r${revision} by ${by.name}`);
    return { plan: headOf(planRow(taskId)!), revision, ...(rewriteWarning ? { rewriteWarning } : {}) };
  });

  /** The Recap gate's switch for a task's project, with the strict-planning requirement the Recap itself has. */
  const gateOnFor = (projectId: string) => {
    const project = tasks.getProject(projectId);
    return project?.overview === "on" && project.requireRecapApproval === "on";
  };
  /** The checks both owner actions on a Recap make: a person, an existing plan, and exactly the current non-empty revision (`stale_recap` otherwise). */
  function ownerRecapRow(taskId: string, revision: number, by: PlanAuthor, verb: string) {
    const task = requireEditable(taskId);
    if (by.kind !== "person") throw new PlanError("plan_invalid", `${task.key}: only the owner ${verb} the Overview, in the Plan card`);
    const row = planRow(taskId);
    if (!row) throw new PlanError("plan_invalid", `${task.key} has no plan`);
    if (!row.recap_body?.trim() || row.recap_revision !== revision)
      throw new PlanError("stale_recap", `The Overview of ${task.key} changed: ${row.recap_body?.trim() ? `it is r${row.recap_revision} now, not r${revision}` : "it has none now"}. Read it again before ${verb === "acknowledges" ? "acknowledging" : "sending your comment"}.`);
    return { task, row };
  }

  /**
   * The owner approves a revision of the Recap (the button was "Acknowledge"). Refused for an agent, and for any revision but the current non-empty one
   * (`stale_recap`: it was changed, cleared or re-set since the owner loaded it). It keeps writing the display acknowledgement. With the gate on it
   * also records the explicit approval the gate reads, and then needs the critic's approval of the current plan and no refresh owed to the Recap.
   * `baseline` is the baseline revision the owner's diff was shown against (null: no text was held); when given it must still be the held one (`stale_recap`), so a
   * Recap whose baseline moved is not approved unseen; omitted, only the revision is checked. The acknowledged text is kept as the next baseline in the same transaction;
   * a request for changes never moves it. A repeat of a recorded approval changes nothing; an Approve after an objection to the same revision clears the objection.
   * `approved` is true only when this call recorded the gate's approval: the caller owes the lead a notice exactly then.
   */
  const acknowledgeRecap = db.transaction((taskId: string, revision: number, by: PlanAuthor, baseline?: number | null) => {
    const { task, row } = ownerRecapRow(taskId, revision, by, "acknowledges");
    // The pair check comes before every other outcome, a repeat included: the owner approves the revision with the difference he was shown.
    if (baseline !== undefined) {
      const held = heldBaseline(row) === null ? null : row.recap_ack_revision;
      if (held !== baseline)
        throw new PlanError("stale_recap", `The Overview of ${task.key} changed: the revision it differs from is ${held === null ? "none" : `r${held}`} now, not ${baseline === null ? "none" : `r${baseline}`}. Read it again before acknowledging.`);
    }
    // Drafts of Recap notes (any revision, Unanchored ones too) would never reach the session once approved: send or delete them first.
    const drafts = db.prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM task_recap_notes WHERE task_id = ? AND state = 'draft'").get(taskId)!.count;
    if (drafts > 0) throw new PlanError("plan_state", `${task.key} has ${drafts} Overview note draft${drafts === 1 ? "" : "s"} not sent yet; send ${drafts === 1 ? "it" : "them"} with the request for changes, or delete ${drafts === 1 ? "it" : "them"}, before approving`);
    const gateOn = gateOnFor(task.projectId);
    if (gateOn && row.state !== "approved")
      throw new PlanError("plan_state", `The plan of ${task.key} is not approved yet (v${row.version} is ${row.state.replace("_", " ")}). Approve the Overview after the critic approved the plan.`);
    if (gateOn && row.recap_refresh_required === 1)
      throw new PlanError("plan_state", `The plan of ${task.key} had a scope change, so its Overview is being refreshed. Approve the new Overview revision once the lead has saved it.`);
    const acknowledge = row.recap_ack_revision !== revision;
    const approve = gateOn && row.recap_gate_approved_revision !== revision;
    const objection = row.recap_changes_revision === revision;
    if (!acknowledge && !approve && !objection) return { plan: headOf(row), changed: false, approved: false };
    const now = new Date().toISOString();
    if (acknowledge) db.prepare("UPDATE task_plans SET recap_ack_revision = ?, recap_ack_body = recap_body, recap_ack_at = ?, recap_ack_by = ?, recap_first_ack_at = COALESCE(recap_first_ack_at, ?) WHERE task_id = ?").run(revision, now, by.name, now, taskId);
    if (approve) db.prepare("UPDATE task_plans SET recap_gate_approved_revision = ?, recap_gate_approved_at = ?, recap_gate_approved_by = ? WHERE task_id = ?").run(revision, now, by.name, taskId);
    if (objection) db.prepare("UPDATE task_plans SET recap_changes_revision = NULL, recap_changes_comment = NULL, recap_changes_at = NULL, recap_changes_by = NULL WHERE task_id = ?").run(taskId);
    comment(taskId, by, `Overview r${revision} ${gateOn ? "approved" : "read"} by ${by.name}${objection ? " (the requested changes are withdrawn)" : ""}`);
    return { plan: headOf(planRow(taskId)!), changed: true, approved: approve };
  });

  /** The most a changes-needed comment holds, in characters. */
  const CHANGES_COMMENT_MAX = 2000;
  /**
   * The owner asks for changes to a revision of the Recap, with a comment that lands on the card in the same transaction. Same refusals as an
   * approval for an agent or a stale revision; the comment must not be blank or hold a secret. An objection to a revision he approved takes
   * that approval back: the revision blocks until a fresh Approve. The same comment twice changes nothing; another comment corrects the first.
   *
   * With `notes` the owner's drafts of Recap notes go with it, in the same transaction (a request with notes needs no comment). `baseline` is
   * the baseline revision the displayed diff was against, checked like Approve's. The order is fixed: the revision and the displayed pair, then
   * the receipt of an identical earlier send (answered before any live draft is looked at, so a retry after a success never fails on the drafts
   * it already sent), then the comment, then the drafts: the token and exactly the live ids, in the order shown. Nothing changes on a refusal.
   * `sent` is set when notes were involved: the notes as they were sent (in Recap order), the receipt key and whether this is a repeat.
   */
  const requestRecapChanges = db.transaction((taskId: string, revision: number, text: string, by: PlanAuthor, options: { baseline?: number | null; notes?: { token: string; ids: readonly string[] } } = {}) => {
    const { task, row } = ownerRecapRow(taskId, revision, by, "comments on");
    if (options.baseline !== undefined) {
      const held = heldBaseline(row) === null ? null : row.recap_ack_revision;
      if (held !== options.baseline)
        throw new PlanError("stale_recap", `The Overview of ${task.key} changed: the revision it differs from is ${held === null ? "none" : `r${held}`} now, not ${options.baseline === null ? "none" : `r${options.baseline}`}. Read it again before sending your comment.`);
    }
    const body = text.trim();
    const live = options.notes && options.notes.ids.length > 0 ? options.notes : null;
    if (live && !recapNotes) throw new Error("Overview notes are not available in this plan store");
    if (!live && !body) throw new PlanError("plan_invalid", `${task.key}: say what has to change in the Overview${options.notes ? ", or send at least one note" : ""}`);
    if (body.length > CHANGES_COMMENT_MAX) throw new PlanError("plan_invalid", `The comment is ${body.length} characters; at most ${CHANGES_COMMENT_MAX}`);
    assertNoSecrets(body, "recap comment");
    const key = live && recapNotes ? recapNotes.sendKey({ pair: [revision, options.baseline ?? null], token: live.token, ids: live.ids, comment: body || null }) : null;
    if (live && recapNotes && key) {
      const receipt = recapNotes.findReceipt(taskId, key);
      if (receipt) {
        const first = recapNotes.receiptNotes(taskId, receipt);
        return { plan: headOf(row), changed: false, comment: row.recap_changes_revision === revision ? row.recap_changes_comment ?? body : body, sent: { notes: first, key, replayed: true as const, delivery: receipt.delivery } };
      }
    }
    // A request that names notes states the drafts it saw, even none: they must be exactly the live ones.
    const sentNotes = recapNotes && options.notes ? recapNotes.commitSend(taskId, { revision, token: options.notes.token, ids: options.notes.ids }) : null;
    if (!live && row.recap_changes_revision === revision && row.recap_changes_comment === body) return { plan: headOf(row), changed: false, comment: body, sent: null };
    const kept = sentNotes && sentNotes.length > 0 ? recapNotesHistoryText(revision, sentNotes) : null;
    // A request with only notes still records an objection with a line: the archive and the owner's view need a non-blank comment.
    const stored = body || kept || "";
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE task_plans SET recap_changes_revision = ?, recap_changes_comment = ?, recap_changes_at = ?, recap_changes_by = ?,
         recap_gate_approved_revision = CASE WHEN recap_gate_approved_revision = ? THEN NULL ELSE recap_gate_approved_revision END,
         recap_gate_approved_at = CASE WHEN recap_gate_approved_revision = ? THEN NULL ELSE recap_gate_approved_at END,
         recap_gate_approved_by = CASE WHEN recap_gate_approved_revision = ? THEN NULL ELSE recap_gate_approved_by END
       WHERE task_id = ?`,
    ).run(revision, stored, now, by.name, revision, revision, revision, taskId);
    tasks.createComment({ taskId, kind: "user", authorName: by.name, body: `Overview r${revision}: changes needed${body ? `\n\n${body}` : ""}${kept ? `\n\n${kept}` : ""}` });
    let sent = null;
    if (live && recapNotes && key && sentNotes) {
      recapNotes.saveReceipt(taskId, key, JSON.stringify({ ids: sentNotes.map((note) => note.id), comment: body || null }));
      sent = { notes: sentNotes, key, replayed: false as const, delivery: "pending" as const };
    }
    return { plan: headOf(planRow(taskId)!), changed: true, comment: stored, sent };
  });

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
  function restore(taskId: string, plan: CapturedPlanRecord | null, deferDebtSync = false): void {
    db.prepare("DELETE FROM task_plan_versions WHERE task_id = ?").run(taskId);
    db.prepare("DELETE FROM task_plans WHERE task_id = ?").run(taskId);
    if (!plan) { if (!deferDebtSync) syncPlanDebt(db, taskId); return; }
    const insertVersion = db.prepare(
      `INSERT INTO task_plan_versions (task_id, version, body, base_version, op, target, summary, author_kind, author_thread, author_name, added, removed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const v of plan.versions)
      insertVersion.run(taskId, v.version, v.body, v.baseVersion, v.op, v.target, v.summary, v.author.kind, v.author.threadId, v.author.name, v.added, v.removed, v.createdAt);
    db.prepare(
      `INSERT INTO task_plans (task_id, format, version, body, state, updated_at, author_kind, author_thread, author_name, reviewer_kind, reviewer_thread, review_version, approved_version, approved_at, first_approved_version, scope_changed_at, recap_body, recap_revision, recap_updated_at, recap_updated_by, recap_ack_revision, recap_ack_body, recap_ack_at, recap_ack_by, recap_first_ack_at, recap_gate_approved_revision, recap_gate_approved_at, recap_gate_approved_by, recap_refresh_required, recap_changes_revision, recap_changes_comment, recap_changes_at, recap_changes_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(taskId, plan.format, plan.version, plan.body, plan.state, plan.updatedAt, plan.updatedBy.kind, plan.updatedBy.threadId, plan.updatedBy.name, plan.reviewer.kind, plan.reviewer.threadId, plan.reviewVersion, plan.approvedVersion, plan.approvedAt, plan.firstApprovedVersion, plan.scopeChangedAt, plan.recapBody, plan.recapRevision, plan.recapUpdatedAt, plan.recapUpdatedBy, plan.recapAckRevision, plan.recapAckRevision === null ? null : plan.recapBaselineBody ?? null, plan.recapAckAt, plan.recapAckBy, plan.recapFirstAckAt, plan.recapGateApprovedRevision ?? null, plan.recapGateApprovedAt ?? null, plan.recapGateApprovedBy ?? null, plan.recapRefreshRequired ? 1 : 0, plan.recapChangesRevision ?? null, plan.recapChangesComment ?? null, plan.recapChangesAt ?? null, plan.recapChangesBy ?? null);
    if (!deferDebtSync) syncPlanDebt(db, taskId);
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

  return { head, get, paused, listVersions, save, saveAttempt, submit, submitPreflight, setState, setStatePreflight, entersReview, setRecap, acknowledgeRecap, requestRecapChanges, gateOnFor, listReviews, captureReviews, advisoryFor, resultRecipients, lastDecidedVersion, diff, latestAgentThread, capture, captureProject, restore, captureReviewsProject, restoreReviews };
}

export type PlanStore = ReturnType<typeof createPlanStore>;
