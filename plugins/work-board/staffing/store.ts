import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { safeText } from "./secret-scan";
import { managerOf } from "../queue/store";
import { choiceFields, staffingPair, type StaffingChoice } from "../shared/staffing-pair";
import type { EventData, EventKind } from "./events";
import { builderInputsSchema, claimBindingSchema, type BuilderInputs, type ClaimBinding, type LaunchRole, type QuotaObservation, type StaffingEvent, type StaffingRoleView, type StaffingRoundView } from "../shared/staffing";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const now = () => new Date().toISOString();

/** The sessions that hold a card's staffing steps now: its lead, the project's manager, the attached planners (never the lead) and the plan's author. */
export function participantsOf(db: Database, taskId: string, projectId: string) {
  const lead = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(taskId)?.thread_id ?? null;
  const planners = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='planner'").all(taskId).map((row) => row.thread_id).filter((id) => id !== lead);
  const planAuthor = db.prepare<[string], { author_thread: string | null }>("SELECT author_thread FROM task_plans WHERE task_id=?").get(taskId)?.author_thread ?? null;
  return { lead, manager: managerOf(db, projectId), planners, planAuthor };
}
export type Participants = ReturnType<typeof participantsOf>;
/** The plan's author when it holds the planner assignment; else the one attached planner while no author is known; else the lead's explicit pick, else nobody. */
export function boundPlannerOf(round: { planner_thread: string | null } | undefined, p: Participants): string | null {
  if (round?.planner_thread && p.planners.includes(round.planner_thread)) return round.planner_thread;
  if (p.planAuthor && p.planners.includes(p.planAuthor)) return p.planAuthor;
  return !p.planAuthor && p.planners.length === 1 ? p.planners[0]! : null;
}

export interface RoundRow { protocol: 1 | 2; id: string; task_id: string; number: number; state: "open" | "superseded" | "closed"; revision: number; scope_epoch: number; plan_version: number | null; declared_by: string; acting: number; planner_thread: string | null; imported: number; created_at: string }
export interface RoleRow {
  lead_pair: string | null; planner_pair: string | null; agreed_pair: string | null;
  round_id: string; role: LaunchRole; revision: number; state: "waiting" | "agreed" | "started" | "fulfilled" | "withdrawn"; reason: string;
  lead_profile: string | null; lead_reason: string | null; lead_by: string | null; lead_at: string | null; lead_quota: string | null; lead_catalog: string | null;
  planner_profile: string | null; planner_reason: string | null; planner_by: string | null; planner_at: string | null; planner_quota: string | null; planner_catalog: string | null;
  inputs: string | null; above_default_reason: string | null;
  agreed_profile: string | null; agreed_how: string | null; agreed_by: string | null; agreed_at: string | null; agreed_reason: string | null;
}
export type AttemptState = "claimed" | "in_progress" | "cap_held" | "reason_held" | "refused" | "started" | "unknown" | "superseded" | "offline_held";
export interface AttemptRow {
  protocol: 1 | 2; expected_digest: string | null; hold_catalog_revision: string | null;
  attempt_id: string; task_id: string; round_id: string; role: LaunchRole; kind: "automatic" | "emergency"; role_revision: number; scope_epoch: number; binding: string;
  state: AttemptState; reason_code: string | null; message: string | null; receipt: string | null; thread_id: string | null; attachment: string | null; created_at: string; updated_at: string; dispatch_seq: number;
}
export const OPEN_ATTEMPT = "('claimed','in_progress','cap_held','unknown')";

export function appendEvent<K extends EventKind>(db: Database, event: { taskId: string; roundId?: string | null; role?: string | null; kind: K; actor: string; data: EventData[K] }): void {
  db.prepare<[string, string | null, string | null, string, string, string, string]>("INSERT INTO staffing_events(task_id, round_id, role, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(event.taskId, event.roundId ?? null, event.role ?? null, event.kind, event.actor, JSON.stringify(event.data), now());
}

export function staffingProtocol(db: Database, projectId: string): 1 | 2 {
  return db.prepare<[string], { protocol: 1 | 2 }>("SELECT protocol FROM staffing_projects WHERE project_id=?").get(projectId)?.protocol ?? 1;
}

export const isEnabled = (db: Database, projectId: string): boolean =>
  db.prepare<[string], { enabled: number }>("SELECT enabled FROM staffing_projects WHERE project_id=?").get(projectId)?.enabled === 1;
/**
 * `enabled_since` is the moment of a real off-to-on change: set on it, cleared on off, kept by a same-value write. A project that was already on when the
 * column was added keeps it null until it is turned off and on again; nothing infers the moment from `updated_at` or the install time.
 */
export function setEnabled(db: Database, projectId: string, enabled: boolean): void {
  const at = now();
  db.prepare<[string, number, string, string | null]>(`INSERT INTO staffing_projects(project_id, enabled, updated_at, enabled_since) VALUES (?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at,
      enabled_since=CASE WHEN excluded.enabled=0 THEN NULL WHEN staffing_projects.enabled=1 THEN staffing_projects.enabled_since ELSE excluded.enabled_since END`)
    .run(projectId, enabled ? 1 : 0, at, enabled ? at : null);
}
export const enabledSince = (db: Database, projectId: string): string | null =>
  db.prepare<[string], { enabled_since: string | null }>("SELECT enabled_since FROM staffing_projects WHERE project_id=? AND enabled=1").get(projectId)?.enabled_since ?? null;

/** How far ahead of this clock an approval time may be and still count: a larger lead is not a real approval. */
const APPROVAL_SKEW_MS = 5 * 60_000;
export type DeclareVerdict = "ok" | "no_plan" | "no_boundary" | "no_approval_time" | "pre_enable";
/**
 * Whether a missing declaration is worth a reminder: the card's current plan is approved, and that approval happened strictly after staffing was turned on.
 * Cards approved earlier (or while the boundary is unknown) stay open for a manual declaration from the Staffing tab and are never reminded.
 */
export function declareVerdict(db: Database, taskId: string, projectId: string): DeclareVerdict {
  const plan = db.prepare<[string], { state: string; approved_at: string | null }>("SELECT state, approved_at FROM task_plans WHERE task_id=?").get(taskId);
  if (plan?.state !== "approved") return "no_plan";
  const since = enabledSince(db, projectId);
  if (since === null) return "no_boundary";
  const approved = Date.parse(plan.approved_at ?? "");
  if (!Number.isFinite(approved) || approved > Date.now() + APPROVAL_SKEW_MS) return "no_approval_time";
  return approved > Date.parse(since) ? "ok" : "pre_enable";
}

export const scopeEpoch = (db: Database, taskId: string): number => db.prepare<[string], { epoch: number }>("SELECT epoch FROM staffing_scope WHERE task_id=?").get(taskId)?.epoch ?? 0;
export const openRound = (db: Database, taskId: string): RoundRow | undefined => db.prepare<[string], RoundRow>("SELECT * FROM staffing_rounds WHERE task_id=? AND state='open'").get(taskId);
export const roundById = (db: Database, id: string): RoundRow | undefined => db.prepare<[string], RoundRow>("SELECT * FROM staffing_rounds WHERE id=?").get(id);
export const roleRow = (db: Database, roundId: string, role: string): RoleRow | undefined => db.prepare<[string, string], RoleRow>("SELECT * FROM staffing_roles WHERE round_id=? AND role=?").get(roundId, role);
export const attemptById = (db: Database, id: string): AttemptRow | undefined => db.prepare<[string], AttemptRow>("SELECT * FROM staffing_attempts WHERE attempt_id=?").get(id);
export const openAttempt = (db: Database, taskId: string, role: string): AttemptRow | undefined =>
  db.prepare<[string, string], AttemptRow>(`SELECT * FROM staffing_attempts WHERE task_id=? AND role=? AND state IN ${OPEN_ATTEMPT}`).get(taskId, role);
export const latestAttempt = (db: Database, taskId: string, role: string, kind?: "automatic" | "emergency"): AttemptRow | undefined =>
  db.prepare<[string, string, string | null, string | null], AttemptRow>("SELECT * FROM staffing_attempts WHERE task_id=? AND role=? AND (? IS NULL OR kind=?) ORDER BY rowid DESC LIMIT 1").get(taskId, role, kind ?? null, kind ?? null);
export interface LaunchRow { attempt_id: string; task_id: string; round_id: string; role: LaunchRole; thread_id: string; attachment: string; fence_released_at: string | null }
/** The role's last confirmed launch in a round: the session that holds it now, or held it last. */
export const lastLaunch = (db: Database, roundId: string, role: string): LaunchRow | undefined =>
  // The chain's tail, not the newest row: an import may insert the launches in any order. A successor request counts only once its own launch is confirmed.
  db.prepare<[string, string], LaunchRow>(`SELECT l.* FROM staffing_launches l WHERE l.round_id=? AND l.role=? AND NOT EXISTS (
    SELECT 1 FROM staffing_events e WHERE e.kind='successor_requested' AND e.round_id=l.round_id AND e.role=l.role AND json_extract(e.data,'$.previousAttemptId')=l.attempt_id
      AND EXISTS (SELECT 1 FROM staffing_launches s WHERE s.attempt_id=json_extract(e.data,'$.attemptId'))) ORDER BY l.rowid DESC LIMIT 1`).get(roundId, role);
export interface SuccessorLink { previousAttemptId: string; previousThreadId: string; reason: string; roleRevision: number | null; staleAttachment: boolean; attachedRow: { id: string; attachedAt: string } | null }
/** The successor request behind an attempt, else undefined. An imported event carries only the four exported fields, so the local ones read as absent. */
export function successorLink(db: Database, attemptId: string): SuccessorLink | undefined {
  const stored = db.prepare<[string], { data: string }>("SELECT data FROM staffing_events WHERE kind='successor_requested' AND json_extract(data,'$.attemptId')=? LIMIT 1").get(attemptId);
  if (!stored) return undefined;
  const data = JSON.parse(stored.data) as Partial<SuccessorLink>;
  return { previousAttemptId: String(data.previousAttemptId), previousThreadId: String(data.previousThreadId), reason: String(data.reason ?? ""), roleRevision: typeof data.roleRevision === "number" ? data.roleRevision : null, staleAttachment: data.staleAttachment === true, attachedRow: data.attachedRow ?? null };
}
export const hasStaffingHistory = (db: Database, taskId: string): boolean => Boolean(db.prepare<[string], { x: number }>("SELECT 1 AS x FROM staffing_rounds WHERE task_id=? LIMIT 1").get(taskId));

export function bumpRound(db: Database, roundId: string): void { db.prepare<[string]>("UPDATE staffing_rounds SET revision=revision+1 WHERE id=?").run(roundId); }
export function bumpRole(db: Database, roundId: string, role: string): void { db.prepare<[string, string]>("UPDATE staffing_roles SET revision=revision+1 WHERE round_id=? AND role=?").run(roundId, role); bumpRound(db, roundId); }

/** Moves an attempt that never reached Spawn Gate's admission out of the way (the change that made it stale decides it). */
export function supersedeUnclaimed(db: Database, taskId: string, role?: string): void {
  db.prepare<[string, string, string | null, string | null]>("UPDATE staffing_attempts SET state='superseded', updated_at=? WHERE task_id=? AND (? IS NULL OR role=?) AND state IN ('claimed','cap_held')").run(now(), taskId, role ?? null, role ?? null);
}

/**
 * A scope change of the approved plan ends the open round and every attempt not yet at Spawn Gate's door. A started or unknown attempt stays: the old
 * scope's session exists or may exist, and a new round cannot mint another for that role while it is open.
 */
export function supersedeForScope(db: Database, taskId: string): void {
  db.prepare<[string]>("INSERT INTO staffing_scope(task_id, epoch) VALUES (?, 1) ON CONFLICT(task_id) DO UPDATE SET epoch=epoch+1").run(taskId);
  const round = openRound(db, taskId);
  if (!round) return;
  db.prepare<[string]>("UPDATE staffing_rounds SET state='superseded', revision=revision+1 WHERE id=?").run(round.id);
  supersedeUnclaimed(db, taskId);
  appendEvent(db, { taskId, roundId: round.id, kind: "superseded", actor: "Work Board", data: { cause: "scope_change", detail: "A scope change of the approved plan reopens staffing; the lead declares the roles again." } });
}

const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T));
export const bindingOf = (row: AttemptRow): ClaimBinding => claimBindingSchema.parse(JSON.parse(row.binding));
export const inputsOf = (row: RoleRow): BuilderInputs | null => (row.inputs === null ? null : builderInputsSchema.parse(JSON.parse(row.inputs)));

export function roleChoice(row: RoleRow, side: "lead" | "planner" | "agreed"): StaffingChoice | null {
  const pair = row[`${side}_pair`];
  return pair === null ? row[`${side}_profile`] : staffingPair.parse(JSON.parse(pair));
}

function proposal(row: RoleRow, side: "lead" | "planner") {
  const choice = roleChoice(row, side);
  if (choice === null) return null;
  return { ...choiceFields(choice), reason: row[`${side}_reason`] ?? "", by: row[`${side}_by`] ?? "", at: row[`${side}_at`] ?? "", catalogRevision: row[`${side}_catalog`], quota: parse<QuotaObservation>(row[`${side}_quota`]) };
}

export function roleView(db: Database, row: RoleRow, hold: StaffingRoleView["hold"]): StaffingRoleView {
  const task = (db.prepare<[string], { task_id: string }>("SELECT task_id FROM staffing_rounds WHERE id=?").get(row.round_id))!.task_id;
  const attempts = db.prepare<[string, string], AttemptRow>("SELECT * FROM staffing_attempts WHERE task_id=? AND role=? ORDER BY rowid").all(task, row.role).filter((attempt) => attempt.round_id === row.round_id);
  const launchRow = lastLaunch(db, row.round_id, row.role) as unknown as Record<string, string | null> | undefined;
  const agreed = roleChoice(row, "agreed");
  const launchedAttempt = attempts.find((attempt) => attempt.attempt_id === launchRow?.attempt_id);
  const receipt = launchedAttempt?.protocol === 2 ? parse<{ selectionReason: string }>(launchedAttempt.receipt) : null;
  const protocol = db.prepare<[string], { protocol: number }>("SELECT protocol FROM staffing_rounds WHERE id=?").get(row.round_id)?.protocol;
  const link = launchRow ? successorLink(db, launchRow.attempt_id!) : undefined;
  return {
    role: row.role, revision: row.revision, state: row.state, reason: row.reason, hold,
    leadProposal: proposal(row, "lead"), plannerProposal: proposal(row, "planner"),
    effective: agreed === null ? null : { ...choiceFields(agreed), how: row.agreed_how ?? "", by: row.agreed_by ?? "", at: row.agreed_at ?? "", reason: row.agreed_reason },
    inputs: inputsOf(row), aboveDefaultReason: row.above_default_reason,
    attempts: attempts.map((attempt) => ({ attemptId: attempt.attempt_id, kind: attempt.kind, state: attempt.state, reasonCode: attempt.reason_code, message: attempt.message, threadId: attempt.thread_id, attachment: attempt.attachment, createdAt: attempt.created_at, updatedAt: attempt.updated_at })),
    launch: launchRow ? { attemptId: launchRow.attempt_id!, kind: launchRow.kind!, profileKey: launchRow.profile_key ?? null, threadId: launchRow.thread_id!, tier: launchRow.tier ?? null, providerId: launchRow.provider_id!, modelId: launchRow.model_id!, effort: launchRow.effort!, catalogRevision: launchRow.catalog_revision ?? null, fallbackReason: launchRow.fallback_reason ?? null, attachment: launchRow.attachment!, createdAt: launchRow.created_at!,
      ...(protocol === 2 ? { placement: { hostId: launchRow.host_id ?? null, environmentId: launchRow.environment_id ?? null, familyKey: launchRow.family_key ?? null } } : {}),
      ...(receipt ? { selectionReason: safeText(receipt.selectionReason) } : {}),
      ...(link ? { successorOf: { previousAttemptId: link.previousAttemptId, previousThreadId: link.previousThreadId, reason: safeText(link.reason) } } : {}),
    } : null,
  };
}

export function eventsOf(db: Database, taskId: string): StaffingEvent[] {
  return db.prepare<[string], { seq: number; round_id: string | null; role: string | null; kind: string; actor: string; data: string; created_at: string }>("SELECT * FROM staffing_events WHERE task_id=? ORDER BY seq").all(taskId)
    .map((event) => ({ seq: event.seq, roundId: event.round_id, role: event.role, kind: event.kind, actor: event.actor, data: JSON.parse(event.data) as Record<string, unknown>, createdAt: event.created_at }));
}

/** Rounds newest first; each carries its roles and its slice of the one durable log, in committed order. */
export function roundViews(db: Database, taskId: string, holdOf: (round: RoundRow, role: RoleRow) => StaffingRoleView["hold"]): StaffingRoundView[] {
  const events = eventsOf(db, taskId);
  const rounds = db.prepare<[string], RoundRow>("SELECT * FROM staffing_rounds WHERE task_id=? ORDER BY number DESC").all(taskId);
  return rounds.map((round) => ({
    id: round.id, number: round.number, state: round.state, revision: round.revision, planVersion: round.plan_version, declaredBy: round.declared_by, acting: round.acting === 1,
    plannerThread: round.planner_thread, imported: round.imported === 1, createdAt: round.created_at,
    roles: db.prepare<[string], RoleRow>("SELECT * FROM staffing_roles WHERE round_id=? ORDER BY CASE role WHEN 'executor' THEN 0 WHEN 'designer' THEN 1 ELSE 2 END").all(round.id)
      .map((role) => roleView(db, role, round.state === "open" ? holdOf(round, role) : null)),
    events: events.filter((event) => event.roundId === round.id),
  }));
}
