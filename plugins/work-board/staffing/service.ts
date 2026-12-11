import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { isDoneIn } from "../db/status-sql";
import { planExemptionActive } from "../plan-exemption/record";
import { recapGateHold } from "../plans/recap-gate";
import { rowOf, START_QUEUE, managerOf } from "../queue/store";
import { startQueueCards, startQueueHead } from "../queue/start-queue";
import { activeStart, unfinishedPredecessors } from "../schedule/store";
import { errorMessage } from "../shared/errors";
import { assertNoSecretsInValue } from "../shared/secret-guard";
import { planningOn } from "../shared/project-settings";
import { isClosedStatus } from "../shared/workflow-policy";
import { firstReachable } from "../steer";
import {
  claimBindingSchema, type BuilderInputs, type ClaimBinding, type HeldCode, type LaunchRole, type QuotaObservation, type SpawnOutcome, type StaffingToolInput, type StaffingView,
} from "../shared/staffing";
import { StaffingError, coded, refuse } from "./errors";
import { staffingSettings } from "./settings";
import { staffingBindingV2, staffingOutcomeV2, type StaffingBindingV2, type StaffingOutcomeV2 } from "../shared/staffing-v2";
import { choiceFields, choiceLabel, staffingPair, type StaffingChoice, type StaffingPair } from "../shared/staffing-pair";
import { attemptDigestV2, readCatalogV2, readOutcomeV2, startAttemptV2, verifyOutcomeV2 } from "./peer-v2";
import { launchIdentity } from "./archive";
import { allMatch, bindingChoice, fulfilmentProof, holderChecks, holderDiagnosis, markedHolders, releasedThreads, unresolvedChildren } from "./fulfillment";
import { CARD_ROLE_LIVE } from "./fulfillment";
import { assertSafeText, safeText } from "./secret-scan";
import { cancelStaleNotices, drainStaffingNotices, noticeStatus, queueNotice, recordDecision, syncDeliveryDecisions, type Decision } from "./notices";
import { childCost, heavyShareExceeded, isUnsupported, listProfiles, observeQuota, readOutcome, startAttempt, type StartMethod } from "./spawn";
import {
  appendEvent, attemptById, bindingOf, bumpRole, bumpRound, eventsOf, hasStaffingHistory, inputsOf, isEnabled, latestAttempt, now, openAttempt, openRound, roleRow, roundViews, scopeEpoch,
  boundPlannerOf, declareVerdict, lastLaunch, participantsOf, roleChoice, staffingProtocol, successorLink, supersedeUnclaimed, type AttemptRow, type Database, type Participants, type RoleRow, type RoundRow,
} from "./store";

/** How long the host may take to confirm a parent before the claim holds as `parent_unavailable`; a test shortens it. */
export const staffingTimeouts = {
  parentMs: 10_000,
  /** An unchanged partial or unavailable outcome is looked at again no sooner than this. */
  outcomeRecheckMs: 15 * 60_000,
};

/** A refusal written for the agent that has to react to it; nothing was changed. */
export { StaffingError };
const REMINDER_MS = 30 * 60_000;
const OUTCOME_REFRESH_MS = 3 * 24 * 60 * 60_000;

type Task = NonNullable<ReturnType<TasksApiStore["tasks"]["getTask"]>>;
type Project = NonNullable<ReturnType<TasksApiStore["tasks"]["getProject"]>>;
type Hold = { code: HeldCode; message: string; child?: true };
type Actor = "lead" | "acting" | "manager";

export function staffingService(bb: BbPluginApi, store: TasksApiStore) {
  const db: Database = bb.storage.database();
  const protocolOf = (projectId: string) => staffingProtocol(db, projectId);
  const { setting, settingOf, activateV2, observeCatalogs } = staffingSettings(bb, store, () => sweep());
  const publish = (task: Pick<Task, "id" | "projectId">) => { publishTasksChanged(bb, task.id, task.projectId); publishCommentsChanged(bb, task.id); };
  const comment = (taskId: string, body: string) => store.tasks.createComment({ taskId, kind: "system", authorName: "Work Board", body });

  // --- Who may do what ---

  const participants = (taskId: string, projectId: string) => participantsOf(db, taskId, projectId);
  const boundPlanner = boundPlannerOf;
  /** The lead steps belong to the current lead; the configured manager takes them only while the lead slot is empty. A former lead has none. */
  const leadActor = (caller: string, p: Participants): Actor | null => (p.lead ? (caller === p.lead ? "lead" : null) : p.manager && caller === p.manager ? "acting" : null);
  const parentOf = (p: Participants): string | null => p.lead ?? p.manager;

  function target(key: string, mustBeOpen = true) {
    const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
    if (!task) return refuse(`Card ${key} was not found`, "card_not_found");
    const project = store.tasks.getProject(task.projectId);
    if (!project) return refuse(`Card ${key} has no project`, "project_not_found");
    if (!isEnabled(db, project.id)) return refuse(`Staffing is off for project ${project.prefix}; the owner turns it on in the project settings`, "staffing_disabled");
    if (!project.linkedBbProjectId) return refuse("The card's project is not linked to a bb project", "project_not_linked");
    if (mustBeOpen && (task.archivedAt || isClosedStatus(project, task.status))) return refuse(`${task.key} is archived, Done or canceled`, "card_closed");
    return { task, project, bbProjectId: project.linkedBbProjectId };
  }

  // --- The gates a start waits behind (the same ones for an automatic and an emergency start) ---

  const planOf = (taskId: string) => db.prepare<[string], { version: number; state: string }>("SELECT version, state FROM task_plans WHERE task_id=?").get(taskId);
  /** A successor start may pass the stale attachment of the one session it replaces, and only that one, once the host showed it is gone. */
  type Replaced = { previousThreadId: string; staleAttachment: boolean; alsoGone?: string[] };
  function syncHold(task: Task, project: Project, role: LaunchRole, replaced?: Replaced, automatic = false): Hold | null {
    if (task.archivedAt || isClosedStatus(project, task.status)) return { code: "stale_claim", message: "The card is archived, Done or canceled." };
    if (!isEnabled(db, project.id)) return { code: "staffing_disabled", message: "Staffing is off for this project." };
    const plan = planOf(task.id);
    if (!planningOn(project) || (plan ? plan.state !== "approved" : role !== "executor" || !planExemptionActive(db, task, project))) return { code: "plan_not_approved", message: "The critic has not approved the current plan." };
    if (!plan && automatic) return { code: "plan_not_approved", message: "Fast-path staffing requires an explicit start: the current lead can use work_board_staffing emergency" };
    const recap = recapGateHold(db, store.tasks, task.id);
    if (recap) return { code: "recap_not_approved", message: recap };
    const blockers = unfinishedPredecessors(db, task.id);
    if (blockers.length) return { code: "dependency_blocked", message: `Blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}.` };
    const queued = rowOf(db, task.id);
    if (queued) {
      if (queued.thread_id !== START_QUEUE) return { code: "queue_blocked", message: "The card is in an executor's queue." };
      if (startQueueHead(startQueueCards(db, project.id))?.taskId !== task.id) return { code: "queue_blocked", message: "The card is not at the head of the start queue." };
    }
    if (activeStart(db, task.id)) return { code: "queue_blocked", message: "The card has a scheduled start or one in flight." };
    return roleOccupancy(task, role, replaced);
  }
  /**
   * Whether the role is free: no conflicting launch evidence, no live holder, no child still to be resolved. Independent of every other gate, so a plan, queue or
   * dependency hold never hides it. Sessions an explicit retry released, and the one a successor replaces, stop holding the role while their rows stay as seen.
   */
  function roleOccupancy(task: Task, role: LaunchRole, replaced?: Replaced): Hold | null {
    const conflict = db.prepare<[string, string]>("SELECT 1 FROM staffing_attempts WHERE task_id=? AND role=? AND reason_code='receipt_conflict' LIMIT 1").get(task.id, role);
    if (conflict) return { code: "role_filled", message: `Conflicting launch evidence for ${role} needs reconciliation.`, child: true };
    const round = openRound(db, task.id);
    const open = round && roleRow(db, round.id, role);
    const passed = JSON.stringify([...(replaced?.staleAttachment ? [replaced.previousThreadId, ...(replaced.alsoGone ?? [])] : []), ...(open ? releasedThreads(db, task.id, open) : [])]);
    const holder = db.prepare<[string, string, string], { thread_id: string }>(`SELECT thread_id FROM task_threads WHERE task_id=? AND role=? AND live_status IN ${CARD_ROLE_LIVE} AND thread_id NOT IN (SELECT value FROM json_each(?)) ORDER BY thread_id`).get(task.id, role, passed);
    if (holder) return { code: "role_filled", message: `${holder.thread_id} already holds the ${role} role on this card.` };
    // A child Spawn Gate confirmed for this role that is not attached yet (or whose attachment is unconfirmed) still fences it, in every round, until it is
    // resolved: attached, confirmed, or gone from the host. A second child must not start beside it.
    const unresolved = db.prepare<[string, string, string], { thread_id: string }>(`SELECT l.thread_id FROM staffing_launches l WHERE l.task_id=? AND l.role=? AND l.attachment IN ('pending','unconfirmed') AND l.fence_released_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM task_threads t WHERE t.task_id=? AND t.thread_id=l.thread_id) LIMIT 1`).get(task.id, role, task.id);
    if (unresolved) return { code: "role_filled", message: `${unresolved.thread_id} was started for the ${role} role and is not attached yet; it must be resolved first.`, child: true };
    return null;
  }
  /** The parent must be the current lead, or the configured manager only while the lead slot is empty, and live. A present but unavailable lead holds; nothing substitutes. */
  async function parentHold(parent: string | null): Promise<Hold | null> {
    if (!parent) return { code: "parent_unavailable", message: "The card has no lead and the project has no manager to own the session." };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), staffingTimeouts.parentMs); });
      return (await Promise.race([firstReachable(bb, [parent], {}, true, false), timeout])) === parent ? null : { code: "parent_unavailable", message: `${parent} is not available to own the session.` };
    } catch {
      // The reason is a fixed sentence: a host error text is not handed to a peer.
      return { code: "parent_unavailable", message: `Could not confirm that ${parent} is available.` };
    } finally { clearTimeout(timer); }
  }

  // --- Writes by the lead and the planner ---

  async function profileChoice(bbProjectId: string, key: string) {
    let list;
    try { list = await listProfiles(bb, bbProjectId); } catch (error) { return refuse(`Spawn Gate's profile catalog could not be read (${errorMessage(error)})`); }
    const entry = list.profiles.find((profile) => profile.key === key);
    if (!entry) return refuse(`Profile ${key} is not in the catalog. Available: ${list.profiles.filter((profile) => profile.status === "available").map((profile) => profile.key).join(", ") || "none"}`);
    if (entry.status !== "available") return refuse(`Profile ${key} is ${entry.status} right now and cannot be proposed`);
    return { entry, revision: list.revision };
  }
  async function checkChoice(projectId: string, bbProjectId: string, role: LaunchRole, input: { profile?: string; pair?: StaffingPair }) {
    const protocol = protocolOf(projectId);
    if (protocol === 1) {
      if (!input.profile || input.pair) return refuse("Choose one Spawn Gate profile in this tracker’s staffing mode");
      const result = await profileChoice(bbProjectId, input.profile);
      return { protocol, revision: result.revision, choice: input.profile as StaffingChoice, heavy: result.entry.heavy };
    }
    if (!input.pair || input.profile) return refuse("Choose one strength and effort pair in this tracker’s staffing mode");
    const catalog = await readCatalogV2(bb, bbProjectId);
    const pair = input.pair;
    if (catalog.state !== "ready") return refuse(`The staffing catalog is ${catalog.state}`);
    if (!catalog.choices.some((choice) => choice.role === role && choice.strength === pair.strength && choice.efforts.includes(pair.effort)))
      return refuse(`The staffing catalog does not offer ${choiceLabel(pair)} for ${role}`);
    return { protocol, revision: catalog.revision, choice: pair as StaffingChoice, heavy: false };
  }

  function assertRoundProtocol(projectId: string, round: RoundRow, protocol: 1 | 2) {
    if (round.protocol !== protocol || protocolOf(projectId) !== protocol) {
      refuse("Staffing mode changed while reading the selection; read the current round and try again", "protocol_changed");
    }
  }

  function mergeInputs(row: RoleRow, inputs: BuilderInputs | undefined, aboveDefaultReason: string | undefined) {
    const merged = inputs ?? inputsOf(row);
    if (merged) {
      coded("invalid_inputs", () => assertNoSecretsInValue(merged, "launch inputs"));
      // The base branch is the one input value an export carries.
      const environment = merged.environment;
      if (environment?.kind === "worktree") coded("invalid_inputs", () => assertSafeText(environment.baseBranch, "base branch"));
    }
    if (aboveDefaultReason) coded("invalid_above_default_reason", () => assertNoSecretsInValue(aboveDefaultReason, "above-default reason"));
    return { inputs: merged, aboveDefaultReason: aboveDefaultReason ?? row.above_default_reason };
  }
  const saveInputs = (roundId: string, role: string, merged: ReturnType<typeof mergeInputs>) =>
    db.prepare<[string | null, string | null, string, string]>("UPDATE staffing_roles SET inputs=?, above_default_reason=? WHERE round_id=? AND role=?").run(merged.inputs ? JSON.stringify(merged.inputs) : null, merged.aboveDefaultReason, roundId, role);

  function declaredRole(round: RoundRow, role: string) {
    return roleRow(db, round.id, role) ?? refuse(`${role} is not a declared role of this card's staffing round`, "role_not_declared");
  }
  const editable = (task: Task, row: RoleRow) => {
    if (row.state === "started" || row.state === "fulfilled" || row.state === "withdrawn") refuse(`The ${row.role} role is already ${row.state}`);
    const attempt = openAttempt(db, task.id, row.role);
    if (attempt?.protocol === 2 && attempt.state === "cap_held") return;
    if (attempt) refuse(`A launch of the ${row.role} role is in flight or unresolved; wait for its outcome`);
  };
  /** A change after an agreement but before a launch is claimed reopens the choice; unclaimed attempts of the old choice end. */
  function reopen(task: Task, row: RoleRow) {
    supersedeUnclaimed(db, task.id, row.role);
    db.prepare<[string, string]>("UPDATE staffing_roles SET state='waiting', agreed_profile=NULL, agreed_pair=NULL, agreed_how=NULL, agreed_by=NULL, agreed_at=NULL, agreed_reason=NULL WHERE round_id=? AND role=?").run(row.round_id, row.role);
  }
  function agree(task: Task, row: RoleRow, choice: StaffingChoice, how: string, by: string, reason: string | null) {
    if (!inputsOf(roleRow(db, row.round_id, row.role)!)) refuse(`The ${row.role} launch needs its builder inputs (task and optional boundary, consumers, brief, plan part, environment): the lead supplies them with its proposal or decision`);
    supersedeUnclaimed(db, task.id, row.role);
    db.prepare("UPDATE staffing_roles SET state='agreed', agreed_profile=?, agreed_pair=?, agreed_how=?, agreed_by=?, agreed_at=?, agreed_reason=? WHERE round_id=? AND role=?")
      .run(typeof choice === "string" ? choice : null, typeof choice === "string" ? null : JSON.stringify(choice), how, by, now(), reason, row.round_id, row.role);
    bumpRole(db, row.round_id, row.role);
    appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: how === "match" ? "match" : how === "override" ? "override" : "decision", actor: by, data: { ...choiceFields(choice), how, reason } });
  }

  function declare(caller: string, input: Extract<StaffingToolInput, { action: "declare" }>) {
    const { task, project } = target(input.key);
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      const actor = leadActor(caller, p);
      if (!actor) return refuse("Only the current lead declares the roles; the manager can only while the card has no lead");
      let round = openRound(db, task.id);
      const epoch = scopeEpoch(db, task.id);
      if (round && round.protocol !== protocolOf(project.id)) refuse("This card has a completed v1 launch round. A new approved scope needs a new v2 round.");
      if (!round) {
        const number = (db.prepare<[string], { n: number | null }>("SELECT MAX(number) AS n FROM staffing_rounds WHERE task_id=?").get(task.id)?.n ?? 0) + 1;
        const id = randomUUID();
        db.prepare("INSERT INTO staffing_rounds(id, task_id, number, state, scope_epoch, plan_version, declared_by, acting, created_at, protocol) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)")
          .run(id, task.id, number, epoch, planOf(task.id)?.version ?? null, caller, actor === "acting" ? 1 : 0, now(), protocolOf(project.id));
        round = openRound(db, task.id)!;
      }
      for (const { role, reason } of input.roles) {
        assertSafeText(reason, "role reason");
        const existing = roleRow(db, round.id, role);
        if (existing && existing.state !== "waiting") refuse(`The ${role} role is already ${existing.state}`);
        if (existing) db.prepare<[string, string, string]>("UPDATE staffing_roles SET reason=? WHERE round_id=? AND role=?").run(reason, round.id, role);
        else db.prepare("INSERT INTO staffing_roles(round_id, role, state, reason) VALUES (?, ?, 'waiting', ?)").run(round.id, role, reason);
      }
      bumpRound(db, round.id);
      appendEvent(db, { taskId: task.id, roundId: round.id, kind: "roles_declared", actor: caller, data: { roles: input.roles, acting: actor === "acting" } });
      return { task, text: `Declared ${input.roles.map((role) => role.role).join(", ")} on ${task.key} (round ${round.number}). The lead and the planner each propose a ${round.protocol === 2 ? "strength and effort pair" : "profile"} per role.` };
    })();
  }

  function selectPlanner(caller: string, input: Extract<StaffingToolInput, { action: "select_planner" }>) {
    const { task, project } = target(input.key);
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p)) return refuse("Only the current lead (or the manager while there is no lead) selects the planner");
      const round = openRound(db, task.id) ?? refuse("Declare the roles first");
      assertSafeText(input.reason, "reason");
      if (!p.planners.includes(input.plannerThreadId)) refuse(`${input.plannerThreadId} is not an attached planner of this card`);
      db.prepare<[string, string]>("UPDATE staffing_rounds SET planner_thread=? WHERE id=?").run(input.plannerThreadId, round.id);
      bumpRound(db, round.id);
      appendEvent(db, { taskId: task.id, roundId: round.id, kind: "planner_selected", actor: caller, data: { plannerThreadId: input.plannerThreadId, reason: input.reason } });
      return { task, text: `${input.plannerThreadId} is the planner of ${task.key}'s staffing round` };
    })();
  }

  async function propose(caller: string, input: Extract<StaffingToolInput, { action: "propose" }>) {
    const { task, project, bbProjectId } = target(input.key);
    const selected = await checkChoice(project.id, bbProjectId, input.role, input);
    const quota: QuotaObservation = await observeQuota(bb);
    if (selected.protocol === 2 && input.heavyReason) refuse("The v2 agreement uses strength and effort; no heavy-model reason is applicable");
    if (selected.heavy && heavyShareExceeded(quota) && !input.heavyReason) refuse(`Profile ${input.profile} is heavy and the observed heavy-model share is above its target: add heavyReason saying why this role needs it`);
    assertSafeText(input.reason, "reason");
    assertSafeText(input.heavyReason, "heavy reason");
    const reason = input.heavyReason ? `${input.reason} Heavy profile: ${input.heavyReason}` : input.reason;
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      const round = openRound(db, task.id) ?? refuse("The lead has not declared the roles of this card yet");
      assertRoundProtocol(project.id, round, selected.protocol);
      const row = declaredRole(round, input.role);
      const lead = leadActor(caller, p);
      const side = lead ? "lead" : caller === boundPlanner(round, p) ? "planner" : null;
      if (!side) return refuse("Only the current lead, or the planner bound to this round, proposes. With several planners the lead selects one (select_planner)");
      if (side === "planner" && !planOf(task.id)) refuse("The planner proposes after it has written the plan");
      const other = side === "lead" ? row.planner_by : row.lead_by;
      if (other === caller) refuse("One session cannot supply both proposals");
      editable(task, row);
      if (row.state === "agreed") reopen(task, row);
      if (side === "lead") {
        const merged = mergeInputs(row, input.inputs, input.aboveDefaultReason);
        if (!merged.inputs) refuse("The lead's proposal carries the builder inputs: add inputs with at least a task");
        saveInputs(round.id, row.role, merged);
      }
      const choice = selected.choice;
      const label = choiceLabel(choice);
      db.prepare(
        `UPDATE staffing_roles SET ${side}_profile=?, ${side}_pair=?, ${side}_reason=?, ${side}_by=?, ${side}_at=?, ${side}_quota=?, ${side}_catalog=? WHERE round_id=? AND role=?`,
      ).run(typeof choice === "string" ? choice : null, typeof choice === "string" ? null : JSON.stringify(choice), reason, caller, now(), JSON.stringify(quota), selected.revision, round.id, row.role);
      bumpRole(db, round.id, row.role);
      appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "proposal", actor: caller, data: { side, ...choiceFields(choice), reason, ...(selected.protocol === 1 ? { heavy: selected.heavy } : {}), catalogRevision: selected.revision, quota } });
      const fresh = roleRow(db, round.id, row.role)!;
      const leadChoice = roleChoice(fresh, "lead");
      const plannerChoice = roleChoice(fresh, "planner");
      if (leadChoice !== null && plannerChoice !== null) {
        if (choiceLabel(leadChoice) === choiceLabel(plannerChoice)) {
          agree(task, fresh, leadChoice, "match", "Work Board", selected.protocol === 1
            ? "The lead and the planner proposed the same profile." : "The lead and the planner proposed the same strength and effort.");
          return { task, text: `Both proposals for ${row.role} name ${label}: agreed. The session starts when every gate allows it.` };
        }
        appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "mismatch", actor: "Work Board", data: { lead: leadChoice, planner: plannerChoice } });
        return { task, text: `The proposals for ${row.role} differ (lead ${choiceLabel(leadChoice)}, planner ${choiceLabel(plannerChoice)}): the lead settles it with action decide.` };
      }
      return { task, text: `Recorded the ${side} proposal ${label} for ${row.role}; waiting for the ${side === "lead" ? "planner" : "lead"}.` };
    })();
  }

  function decide(caller: string, input: Extract<StaffingToolInput, { action: "decide" }>) {
    const { task, project } = target(input.key);
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p)) return refuse("Only the current lead (or the manager while there is no lead) settles a mismatch");
      const round = openRound(db, task.id) ?? refuse("There is no open staffing round");
      const row = declaredRole(round, input.role);
      editable(task, row);
      if (row.revision !== input.expectedRevision) refuse(`The ${input.role} role changed (revision ${row.revision}, you read ${input.expectedRevision}); read it again with staffing show`);
      const leadChoice = roleChoice(row, "lead");
      const plannerChoice = roleChoice(row, "planner");
      if (row.state !== "waiting" || !leadChoice || !plannerChoice || choiceLabel(leadChoice) === choiceLabel(plannerChoice)) refuse("A decision settles two recorded proposals that differ");
      assertSafeText(input.reason, "reason");
      saveInputs(round.id, row.role, mergeInputs(row, input.inputs, input.aboveDefaultReason));
      const profile = input.choose === "planner" ? plannerChoice : leadChoice;
      agree(task, row, profile, input.choose === "planner" ? "lead_accept" : "lead_keep", caller, input.reason);
      return { task, text: `${row.role}: ${choiceLabel(profile)} agreed (${input.choose === "planner" ? "the planner's proposal accepted" : "the lead's proposal kept"}).` };
    })();
  }

  async function override(caller: string, input: Extract<StaffingToolInput, { action: "override" }>) {
    const { task, project, bbProjectId } = target(input.key);
    const selected = await checkChoice(project.id, bbProjectId, input.role, input);
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p) && caller !== p.manager) return refuse("Only the current lead or the configured manager overrides a profile");
      const round = openRound(db, task.id) ?? refuse("There is no open staffing round");
      assertRoundProtocol(project.id, round, selected.protocol);
      const row = declaredRole(round, input.role);
      editable(task, row);
      if (row.revision !== input.expectedRevision) refuse(`The ${input.role} role changed (revision ${row.revision}, you read ${input.expectedRevision}); read it again with staffing show`);
      assertSafeText(input.reason, "reason");
      saveInputs(round.id, row.role, mergeInputs(row, input.inputs, input.aboveDefaultReason));
      agree(task, row, selected.choice, "override", caller, input.reason);
      return { task, text: `${row.role}: overridden to ${choiceLabel(selected.choice)}. Catalog revision ${selected.revision}.` };
    })();
  }

  /**
   * The explicit start of the agreed variant for a role counted as fulfilled: asked after the matching holder left, or when the old mark proves nothing. Every
   * fact is read again in the transaction; a session still attached is passed only when the host showed it gone. Nothing here starts a session: the role is
   * agreed again and the ordinary pass, with every gate and the occupancy check, does.
   */
  async function retryFulfilled(caller: string, input: Extract<StaffingToolInput, { action: "retry" }>, task: Task, project: Project, seenRound: RoundRow, seen: RoleRow) {
    const deny = (code: string, text: string): never => refuse(`[${code}] ${text}`, code);
    const holders = markedHolders(db, seenRound.id, seen.role) ?? [];
    type Link = { id: string; attached_at: string };
    // Only an attachment to this card in this role holds it: a former holder now attached in another role never blocks the retry.
    const linkOf = (id: string) => db.prepare<[string, string, string], Link>("SELECT id, attached_at FROM task_threads WHERE task_id=? AND thread_id=? AND role=?").get(task.id, id, seen.role);
    // Every marked holder that is still attached, whatever its status, is read on the host; the transaction checks the row is still the one that was read.
    const seenLinks = new Map<string, { link: Link; host: "gone" | "live" | "unknown" }>();
    for (const id of holders) { const link = linkOf(id); if (link) seenLinks.set(id, { link, host: await hostState(id) }); }
    return db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p) && caller !== p.manager) return deny("not_authorized", "Only the current lead or the configured manager asks for a new attempt");
      try { assertSafeText(input.reason, "reason"); } catch (error) { return deny("invalid_reason", errorMessage(error)); }
      const round = openRound(db, task.id);
      if (!round || round.id !== seenRound.id) return deny("round_changed", "The staffing round changed; read it again with bb work-board staffing show");
      const row = roleRow(db, round.id, seen.role);
      if (!row || row.state !== "fulfilled" || row.revision !== seen.revision) return deny("stale_revision", `The ${seen.role} role changed; read it again with bb work-board staffing show`);
      if (openAttempt(db, task.id, row.role)) return deny("launch_in_flight", `A launch of the ${row.role} role is in flight or unresolved; wait for its outcome`);
      const released: { threadId: string; linkId: string; attachedAt: string }[] = [];
      for (const id of holders) {
        const now = linkOf(id);
        if (!now) continue;
        const read = seenLinks.get(id);
        if (!read || read.link.id !== now.id || read.link.attached_at !== now.attached_at) return deny("reattached", `${id} was attached to the card again while the host was read; nothing was changed, try again`);
        if (read.host === "live") return deny("previous_session_live", `${id}, the session the role was counted for, is still attached and exists on the host: finish its handover and detach or archive it first`);
        if (read.host !== "gone") return deny("host_unknown", `The host did not confirm that ${id} is gone, and it is still attached; nothing was changed, try again`);
        released.push({ threadId: id, linkId: now.id, attachedAt: now.attached_at });
      }
      // Occupancy is read on its own: a plan, queue or dependency hold neither blocks the retry nor hides a live holder, a conflict or an unresolved child.
      const gate = roleOccupancy(task, row.role, released.length ? { previousThreadId: released[0]!.threadId, staleAttachment: true, alsoGone: released.slice(1).map((entry) => entry.threadId) } : undefined);
      if (gate) return deny(gate.child ? "role_unresolved" : "role_held", `The ${row.role} role is not free: ${gate.message}`);
      db.prepare<[string, string]>("UPDATE staffing_roles SET state='agreed' WHERE round_id=? AND role=? AND state='fulfilled'").run(round.id, row.role);
      bumpRole(db, round.id, row.role);
      appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "fulfilled_retry_requested", actor: caller, data: { reason: input.reason, roleRevision: row.revision + 1, released } });
      return { task, text: `${row.role} is agreed again; the agreed variant starts when every gate allows it.`, attempt: null as AttemptRow | null };
    })();
  }

  async function retry(caller: string, input: Extract<StaffingToolInput, { action: "retry" }>) {
    const { task, project } = target(input.key);
    const seenRound = openRound(db, task.id);
    const seenRole = seenRound && roleRow(db, seenRound.id, input.role);
    if (seenRound && seenRole?.state === "fulfilled") return retryFulfilled(caller, input, task, project, seenRound, seenRole);
    const result = db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p) && caller !== p.manager) return refuse("Only the current lead or the configured manager asks for a new attempt");
      assertSafeText(input.reason, "reason");
      const round = openRound(db, task.id) ?? refuse("There is no open staffing round");
      const row = declaredRole(round, input.role);
      editable(task, row);
      if (row.state !== "agreed") refuse(`The ${input.role} role has no agreed profile to launch`);
      const latest = latestAttempt(db, task.id, row.role, "automatic");
      if (latest?.protocol === 2 && latest.state === "cap_held" && latest.round_id === round.id) {
        appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "retry", actor: caller, data: { reason: input.reason, after: latest.reason_code ?? latest.state } });
        return { task, text: `Rechecking the existing attempt for ${row.role}.`, attempt: latest };
      }
      if (!latest || !["refused", "reason_held", "offline_held"].includes(latest.state)) refuse("The last attempt did not end in a refusal or hold, so there is nothing to retry");
      bumpRole(db, round.id, row.role);
      appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "retry", actor: caller, data: { reason: input.reason, after: latest.reason_code ?? latest.state } });
      return { task, text: `A new attempt for ${row.role} will be made after the correction.`, attempt: null };
    })();
    if (result.attempt) await recheckV2Hold(result.attempt, true);
    return result;
  }

  // --- Attempts: one durable claim, then Spawn Gate ---

  const methodOf = (kind: AttemptRow["kind"]): StartMethod => (kind === "automatic" ? "staffing.start.v1" : "staffing.emergency.start.v1");

  /** The claim is stored first: Spawn Gate reads it back from `staffing.claim.get.v1`, and a restart finds it again. */
  function claim(task: Task, project: Project, round: RoundRow, row: RoleRow, parent: string, extra: ({ kind: "automatic" } & ({ profileKey: string } | { selection: StaffingPair })) | { kind: "emergency"; actorThreadId: string; reason: string; selection: unknown }, inputs: BuilderInputs, aboveDefaultReason: string | null): AttemptRow {
    const attemptId = randomUUID();
    const raw = {
      ...extra, attemptId, projectId: project.linkedBbProjectId, taskId: task.id, roundId: round.id, roundRevision: round.revision, role: row.role, parentThreadId: parent,
      builderInputs: inputs, ...(aboveDefaultReason ? { aboveDefaultReason } : {}),
    };
    const binding = round.protocol === 2 ? staffingBindingV2.parse(raw) : claimBindingSchema.parse(raw);
    const digest = round.protocol === 2 ? attemptDigestV2(staffingBindingV2.parse(binding)) : null;
    const at = now();
    db.prepare("INSERT INTO staffing_attempts(attempt_id, task_id, round_id, role, kind, role_revision, scope_epoch, binding, state, created_at, updated_at, protocol, expected_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)")
      .run(attemptId, task.id, round.id, row.role, extra.kind, row.revision, round.scope_epoch, JSON.stringify(binding), at, at, round.protocol, digest);
    appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "claim", actor: "Work Board", data: {
      attemptId, kind: extra.kind, roundRevision: round.revision,
      ...(extra.kind === "automatic" ? "profileKey" in extra ? { profile: extra.profileKey } : { pair: extra.selection } : {}),
    } });
    return attemptById(db, attemptId)!;
  }

  /**
   * Whether the catalog Spawn Gate serves cannot be used for a role that has had no attempt yet: it cannot be read at all, has no available profile,
   * or lacks a profile the role chose. Read fresh when a manual start is asked for; never stored and never an input to a launch.
   */
  async function catalogBlock(bbProjectId: string): Promise<(row: RoleRow) => "catalog_unavailable" | "catalog_invalid" | null> {
    let available: Set<string>;
    try { available = new Set((await listProfiles(bb, bbProjectId)).profiles.filter((profile) => profile.status === "available").map((profile) => profile.key)); } catch { return () => "catalog_unavailable"; }
    return (row) => {
      const chosen = [row.agreed_profile, row.lead_profile, row.planner_profile].filter((key): key is string => key !== null);
      return available.size === 0 || chosen.some((key) => !available.has(key)) ? "catalog_invalid" : null;
    };
  }

  async function catalogBlockV2(bbProjectId: string): Promise<(row: RoleRow) => string | null> {
    const catalog = await readCatalogV2(bb, bbProjectId).catch(() => null);
    return (row) => {
      if (!catalog || catalog.state === "unavailable") return "catalog_unavailable";
      const available = catalog.choices.filter((choice) => choice.role === row.role);
      if (available.length === 0) return "catalog_empty";
      const choices = ["agreed", "lead", "planner"] as const;
      const unusable = choices.map((side) => roleChoice(row, side)).some((pair) =>
        pair !== null && (typeof pair === "string" || !available.some((choice) => choice.strength === pair.strength && choice.efforts.includes(pair.effort))));
      return unusable ? "no_eligible_selection" : null;
    };
  }

  type ManualSelection = { kind: "profile"; profileKey: string } | ({ kind: "pair" } & StaffingPair) | { kind: "explicit"; providerId: string; modelId: string; effort: string };
  /** The selection of a manual start: one profile (v1), one pair (v2) or one explicit provider, model and effort. Optional only where the role may already have an agreed one. */
  function manualSelection(protocol: 1 | 2, input: { profile?: string | undefined; pair?: StaffingPair | undefined; providerId?: string | undefined; modelId?: string | undefined; effort?: string | undefined }, required: true): ManualSelection;
  function manualSelection(protocol: 1 | 2, input: { profile?: string | undefined; pair?: StaffingPair | undefined; providerId?: string | undefined; modelId?: string | undefined; effort?: string | undefined }, required: false): ManualSelection | undefined;
  function manualSelection(protocol: 1 | 2, input: { profile?: string | undefined; pair?: StaffingPair | undefined; providerId?: string | undefined; modelId?: string | undefined; effort?: string | undefined }, required: boolean): ManualSelection | undefined {
    const hasExplicit = input.providerId !== undefined || input.modelId !== undefined || input.effort !== undefined;
    if (input.profile && (input.pair || hasExplicit)) refuse("Choose a profile key or an explicit provider, model and effort, not both", "invalid_selection");
    if (input.pair && hasExplicit) refuse("Choose a strength and effort pair or an explicit provider, model and effort, not both", "invalid_selection");
    if (protocol === 1 && input.pair || protocol === 2 && input.profile) refuse("The manual selection must use the current staffing protocol", "invalid_selection");
    if (!input.profile && !input.pair && !hasExplicit && !required) return undefined;
    if (!input.profile && !input.pair && !(input.providerId && input.modelId && input.effort))
      refuse(protocol === 1 ? "Give a profile key, or all of providerId, modelId and effort" : "Give a strength and effort pair, or all of providerId, modelId and effort", "invalid_selection");
    return input.profile ? { kind: "profile", profileKey: input.profile }
      : input.pair ? { kind: "pair", ...input.pair }
      : { kind: "explicit", providerId: input.providerId!, modelId: input.modelId!, effort: input.effort! };
  }

  async function emergency(caller: string, input: Extract<StaffingToolInput, { action: "emergency" }>) {
    const { task, project, bbProjectId } = target(input.key);
    const protocol = protocolOf(project.id);
    const selection = manualSelection(protocol, input, true);
    assertSafeText(input.reason, "emergency reason");
    const parentGate = await parentHold(parentOf(participants(task.id, project.id)));
    if (parentGate) refuse(`The manual start is refused: ${parentGate.message}`);
    const blockedBy = protocol === 1 ? await catalogBlock(bbProjectId) : await catalogBlockV2(bbProjectId);
    const attempt = db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p)) return refuse("Only the current lead starts a session by hand; the manager only while the card has no lead");
      const round = openRound(db, task.id) ?? refuse("There is no open staffing round");
      assertRoundProtocol(project.id, round, protocol);
      const row = declaredRole(round, input.role);
      if (row.state === "started" || row.state === "fulfilled" || row.state === "withdrawn") refuse(`The ${input.role} role is already ${row.state}`);
      const open = openAttempt(db, task.id, row.role);
      if (open && !(open.protocol === 2 && open.state === "cap_held")) refuse(open.state === "unknown" ? "An earlier launch of this role has an unknown outcome: reconcile it first (it may have started a session)" : "A launch of this role is already in flight");
      // The critic's plan approval, the owner's Approve, dependencies, the queue and role occupancy still apply to a manual start.
      const gate = syncHold(task, project, row.role);
      if (gate) refuse(`The manual start is held by the same gates as an automatic one (${gate.code}): ${gate.message}`);
      // What blocks the automatic path: its last attempt ended in a refusal or a hold, or, before any attempt, the catalog cannot be used for this role.
      // A superseded attempt never reached Spawn Gate, so it counts as no attempt. An open attempt was refused above.
      const last = latestAttempt(db, task.id, row.role);
      const latest = last?.state === "superseded" ? undefined : last;
      const previous = !planOf(task.id) && !latest ? "fast_path" : latest ? (["refused", "reason_held", "offline_held", "cap_held"].includes(latest.state) ? latest.reason_code ?? latest.state : null) : blockedBy(row);
      if (previous === null) refuse(latest
        ? "A manual start follows an automatic start that was blocked or refused; this role's last attempt is not"
        : "A manual start follows an automatic start that was blocked or refused, or a catalog that cannot be read or has no usable profile for this role; neither applies to this role");
      const merged = mergeInputs(row, input.inputs, input.aboveDefaultReason);
      if (!merged.inputs) refuse("Give the builder inputs (at least a task) for the manual start");
      if (input.inputs || input.aboveDefaultReason) saveInputs(round.id, row.role, merged);
      const parent = parentOf(p) ?? refuse("There is no parent to own the session");
      if (open) supersedeExact(open);
      const fresh = roleRow(db, round.id, row.role)!;
      const created = claim(task, project, round, fresh, parent, { kind: "emergency", actorThreadId: caller, reason: input.reason, selection }, merged.inputs, merged.aboveDefaultReason);
      appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "emergency_requested", actor: caller, data: { attemptId: created.attempt_id, reason: input.reason, selection, acting: p.lead === null, previous } });
      return created;
    })();
    const settled = await dispatch(attempt);
    return { task, text: describeOutcome(input.role, settled) };
  }

  /** What the host says about a session: gone (archived, deleted or no such thread), live, or unknown. Any other failure proves nothing, so it never counts as gone. */
  async function hostState(threadId: string): Promise<"gone" | "live" | "unknown"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), staffingTimeouts.parentMs); });
      const thread = await Promise.race([bb.sdk.threads.get({ threadId }), timeout]);
      return thread.archivedAt != null || thread.deletedAt != null ? "gone" : "live";
    } catch (error) {
      return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "gone" : "unknown";
    } finally { clearTimeout(timer); }
  }

  /**
   * A logged replacement for a started role whose session is gone from the card or the host. It is stored as a manual attempt and goes through the same
   * claim, gates and Spawn Gate admission as any start; only the `successor_requested` event, written in the same transaction, marks it. The role stays
   * `started`, so the automatic pass never starts a second session beside it.
   */
  async function successor(caller: string, input: Extract<StaffingToolInput, { action: "successor" }>) {
    const { task, project } = target(input.key);
    const protocol = protocolOf(project.id);
    const requested = manualSelection(protocol, input, false);
    coded("invalid_reason", () => assertSafeText(input.reason, "successor reason"));
    // The host is read before the transaction; the transaction checks that the launch it was read for is still the role's last one.
    const seenRound = openRound(db, task.id);
    const seen = seenRound && lastLaunch(db, seenRound.id, input.role);
    const host = seen ? await hostState(seen.thread_id) : "unknown";
    const parentGate = await parentHold(parentOf(participants(task.id, project.id)));
    if (parentGate) refuse(`The successor start is refused: ${parentGate.message}`, parentGate.code);
    const attempt = db.transaction(() => {
      const p = participants(task.id, project.id);
      if (!leadActor(caller, p)) return refuse("Only the current lead starts a successor; the manager only while the card has no lead", "not_current_lead");
      const round = openRound(db, task.id) ?? refuse("There is no open staffing round", "no_open_round");
      assertRoundProtocol(project.id, round, protocol);
      const row = declaredRole(round, input.role);
      if (row.state !== "started") refuse(`The ${input.role} role is ${row.state}, not started: a successor replaces the session of a started role.${row.state === "waiting" || row.state === "agreed" ? " Use propose, override or emergency to start it." : row.state === "fulfilled" ? " A fulfilled role was counted from a session of an earlier round and has no launch of this round to replace. If that session ran another variant than the agreed one, release the role (detach or archive the session) and the agreed variant starts by itself; once a matching holder is gone, call retry with a reason." : ""}`, "role_not_started");
      if (row.revision !== input.expectedRevision) refuse(`The ${input.role} role changed (revision ${row.revision}, you read ${input.expectedRevision}); read it again with bb work-board staffing show`, "stale_revision");
      const last = lastLaunch(db, round.id, row.role) ?? refuse(`The ${input.role} role has no confirmed launch to replace`, "no_previous_launch");
      if (last.attempt_id !== input.previousAttemptId) refuse(`The last confirmed launch of ${input.role} is attempt ${last.attempt_id}, not ${input.previousAttemptId}; read it again with bb work-board staffing show`, "stale_previous_attempt");
      if (seen?.attempt_id !== last.attempt_id) refuse("The role's launch changed while the host was read; read it again with bb work-board staffing show and repeat", "launch_changed");
      if (attemptById(db, last.attempt_id)?.reason_code === "receipt_conflict") refuse(`Conflicting launch evidence for ${input.role} (attempt ${last.attempt_id}) needs reconciliation first; the barrier stays until it is resolved`, "receipt_conflict");
      const open = openAttempt(db, task.id, row.role);
      if (open) {
        if (open.state === "unknown") refuse("An earlier launch of this role has an unknown outcome: reconcile it first (it may have started a session)", "outcome_unknown");
        if (successorLink(db, open.attempt_id)) refuse(`A successor start of this role is already in flight or held (attempt ${open.attempt_id}${open.reason_code ? `, ${open.reason_code}` : ""}); it goes on by itself under this attempt id when the barrier clears, so there is nothing to repeat`, "successor_in_flight");
        refuse("A launch of this role is already in flight", "launch_in_flight");
      }
      const attached = db.prepare<[string, string], { id: string; attached_at: string; live_status: string }>("SELECT id, attached_at, live_status FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, last.thread_id);
      let staleAttachment = false;
      if (attached) {
        if (host === "unknown") refuse(`The host did not say whether ${last.thread_id} still exists, and it is attached to ${task.key}: nothing proves it is gone, so nothing was started; try again`, "host_unknown");
        if (host === "live") refuse(`${last.thread_id}, the session that started the ${input.role} role, is still attached to ${task.key} (${attached.live_status}) and exists on the host. A successor replaces a session that is detached, archived, deleted or missing: after it hands its work off, detach or archive it, then call successor again`, "previous_session_live");
        staleAttachment = true;
      } else if ((last.attachment === "pending" || last.attachment === "unconfirmed") && last.fence_released_at === null) {
        refuse(`${last.thread_id} was started for the ${input.role} role, but its attachment to ${task.key} was never confirmed (${last.attachment}), so detaching it does not show it is gone. Archive it: once the host confirms it is archived or gone, the next reconciliation pass clears this barrier, and then you call successor again`, "previous_attachment_unconfirmed");
      }
      const gate = syncHold(task, project, row.role, { previousThreadId: last.thread_id, staleAttachment });
      if (gate) refuse(`The successor start is held by the same gates as any start (${gate.code}): ${gate.message}`, gate.code);
      // An explicit choice always wins and goes through the manual-start checks. Without one, the role's agreed selection is the successor's only when the
      // last launch actually used it; a launch started by hand with another one, or a role with no agreement, needs its own choice.
      const agreed = roleChoice(row, "agreed");
      const previous = attemptById(db, last.attempt_id);
      const used = previous ? bindingChoice(previous.protocol === 2 ? staffingBindingV2.parse(JSON.parse(previous.binding)) : bindingOf(previous)) : null;
      const reuse = agreed !== null && used !== null && choiceLabel(used) === choiceLabel(agreed);
      const hint = protocol === 1 ? "give a profile key, or all of providerId, modelId and effort" : "give a strength and effort pair, or all of providerId, modelId and effort";
      const selection = requested ?? (reuse ? (typeof agreed === "string" ? { kind: "profile" as const, profileKey: agreed } : { kind: "pair" as const, ...agreed })
        : refuse(`${agreed === null ? "The role has no agreed selection" : "The last launch of the role did not use its agreed selection"}, so the successor needs its own: ${hint}`, "selection_required"));
      const merged = mergeInputs(row, input.inputs, input.aboveDefaultReason);
      // A reason saved with the agreed selection covers that selection only; an explicit choice carries the reason of this call or none.
      const aboveDefaultReason = requested ? input.aboveDefaultReason ?? null : merged.aboveDefaultReason;
      const parent = parentOf(p) ?? refuse("There is no parent to own the session", "parent_unavailable");
      const created = claim(task, project, round, row, parent, { kind: "emergency", actorThreadId: caller, reason: input.reason, selection }, merged.inputs!, aboveDefaultReason);
      appendEvent(db, { taskId: task.id, roundId: round.id, role: row.role, kind: "successor_requested", actor: caller, data: {
        attemptId: created.attempt_id, previousAttemptId: last.attempt_id, previousThreadId: last.thread_id, reason: input.reason, selection, acting: p.lead === null, roleRevision: row.revision, staleAttachment,
        attachedRow: attached ? { id: attached.id, attachedAt: attached.attached_at } : null,
      } });
      return created;
    })();
    const settled = await dispatch(attempt);
    return { task, text: describeOutcome(input.role, settled) };
  }

  function describeOutcome(role: string, row: AttemptRow): string {
    if (successorLink(db, row.attempt_id)) {
      const again = "Fix the cause, then call work_board_staffing successor again with the current expectedRevision and previousAttemptId (bb work-board staffing show prints the role's revision and the launch attempt id; --json has both).";
      // Every non-started answer starts with its code: Spawn Gate's or the local barrier's. The waiting and unknown answers keep their own instructions.
      const tag = (code: string) => `[${code}] `;
      switch (row.state) {
        case "started": return `${role}: successor ${row.thread_id} started.`;
        case "claimed": case "in_progress": return `${tag("claim_pending")}${role}: the successor start is held pending a ready claim; it goes on under attempt ${row.attempt_id}, so do not call successor again.`;
        case "cap_held": return `${tag(row.reason_code ?? "held")}${role}: the successor start is held (${row.reason_code}): ${row.message}. It stays under attempt ${row.attempt_id} and is asked again when the barrier clears, so do not call successor again.`;
        case "unknown": return `${tag("outcome_unknown")}${role}: the successor outcome is unknown. A session may exist. Work Board reconciles attempt ${row.attempt_id} by that id and never starts a second one; do not call successor again.`;
        case "superseded": return `${tag("stale_claim")}${role}: the successor request ended before Spawn Gate read it: the card changed (the replaced session was attached again, the lead changed, or the role's launch moved on). Nothing was started. ${again}`;
        case "offline_held": return `${tag("spawn_gate_unavailable")}${role}: Spawn Gate is not reachable, so the successor start is held and the manager was told. Once it answers, call work_board_staffing successor again.`;
        case "refused": case "reason_held": return `${tag(row.reason_code ?? "refused")}${role}: the successor start was refused before anything started (${row.reason_code}): ${row.message} ${again}`;
        default: return `${role}: successor ${row.state}.`;
      }
    }
    switch (row.state) {
      case "started": return `${role}: started ${row.thread_id}.`;
      case "claimed": return `${role}: the launch is held pending a ready claim.`;
      case "unknown": return `${role}: the outcome is unknown. A session may exist; it is reconciled by attempt id and not retried.`;
      case "offline_held": return `${role}: Spawn Gate is not reachable, so the start is held and the manager was told.`;
      case "refused": case "reason_held": return `${role}: refused before anything started (${row.reason_code}): ${row.message}`;
      default: return `${role}: ${row.state}.`;
    }
  }

  const OPEN_STATES = ["claimed", "in_progress", "cap_held"];
  const ATTACHMENT_RANK = { pending: 0, unconfirmed: 1, confirmed: 2 } as const;
  /** Attempts a dispatch in this process holds right now: nothing else may replay them. */
  const live = new Set<string>();

  /**
   * Records what Spawn Gate answered for one attempt. The attempt is read again inside the settlement transaction, after the await that brought the
   * answer, and the answer must name exactly this attempt. A confirmed child is a fact and is always recorded, whatever became of the attempt or its
   * round meanwhile; every other answer moves only an attempt still open (or an unknown one a confirmed refusal settles), so a late, stale or repeated
   * answer never revives a superseded, refused or started attempt, and an attachment never goes backwards.
   */
  function settle(attemptId: string, response: SpawnOutcome | StaffingOutcomeV2, protocol: 1 | 2 = 1): AttemptRow | undefined {
    const peek = attemptById(db, attemptId);
    if (peek?.protocol !== protocol) return undefined;
    if (protocol === 1 && response.attemptId !== attemptId) {
      bb.log.warn(`Spawn Gate answered for attempt ${response.attemptId} while Work Board asked about ${attemptId}; the answer is not used`);
      return settle(attemptId, { attemptId, status: "unknown", message: "Spawn Gate answered with another attempt id, so the outcome of this launch is not verified." });
    }
    const task = store.tasks.getTask(peek.task_id)!;
    const project = store.tasks.getProject(task.projectId)!;
    db.transaction(() => {
      const row = attemptById(db, attemptId)!;
      const binding = protocol === 2 ? staffingBindingV2.parse(JSON.parse(row.binding)) : bindingOf(row);
      const p = participants(task.id, project.id);
      // A start that was refused or held goes to the current lead only; the manager hears about an incident (an unknown outcome, a second child, an emergency start).
      const toLead = p.lead;
      const open = OPEN_STATES.includes(row.state);
      const notify = (kind: string, to: string | null, none: "lead" | "manager", text: string, step = "") => notifyAttempt(task, project, row, { kind, key: kind, to, none, text, step });
      const set = (state: AttemptRow["state"], fields: Partial<Pick<AttemptRow, "reason_code" | "message" | "receipt" | "thread_id" | "attachment">> = {}) => {
        db.prepare<[string, string | null, string | null, string | null, string | null, string | null, string, string]>("UPDATE staffing_attempts SET state=?, reason_code=?, message=?, receipt=?, thread_id=?, attachment=?, updated_at=? WHERE attempt_id=?")
          .run(state, fields.reason_code ?? null, fields.message ?? null, fields.receipt ?? row.receipt, fields.thread_id ?? row.thread_id, fields.attachment ?? row.attachment, now(), row.attempt_id);
      };
      const link = task.key;
      const successorOf = successorLink(db, row.attempt_id);
      const label = successorOf ? "successor" : row.kind;
      let out = response;
      if (protocol === 2) {
        const previous = row.receipt === null ? null : staffingOutcomeV2.parse(JSON.parse(row.receipt));
        const verified = verifyOutcomeV2(staffingBindingV2.parse(binding), row.expected_digest!,
          previous?.status === "started" ? previous : null, staffingOutcomeV2.parse(response));
        if (verified.kind === "unchanged") return;
        if (verified.kind === "conflict") {
          notify("unknown", p.manager, "manager", `Spawn Gate reported conflicting launch evidence for ${row.role} on ${link} (attempt ${attemptId}). The existing launch fence and receipt are preserved.`, "receipt_conflict");
          if (row.state === "started" || open && row.state !== "claimed") {
            set(row.state === "started" ? "started" : "unknown", {
              reason_code: "receipt_conflict", message: "Spawn Gate returned conflicting launch evidence.",
            });
          }
          return;
        }
        if (verified.kind === "unverified") {
          if (!open || row.state === "claimed") return;
          out = { attemptId, status: "unknown", message: "Spawn Gate has not confirmed the outcome for this binding." };
        }
      }
      if (protocol === 2 && "message" in out) out = { ...out, message: safeText(out.message) };
      if (out.status === "started") {
        if (row.thread_id !== null && row.thread_id !== out.threadId) {
          // A confirmed child stays the child: a different one is reported, never recorded over it.
          bb.log.warn(`Spawn Gate reported ${out.threadId} for attempt ${row.attempt_id}, which already has child ${row.thread_id}; the report is ignored`);
          notify("unknown", p.manager, "manager", `Spawn Gate reported a second child (${out.threadId}) for the ${row.role} role on ${link}, which already has ${row.thread_id} from the same attempt. The first child stays recorded; check the card's attachments before acting.`, "second_child");
          return;
        }
        if (row.state === "started") {
          const have = ATTACHMENT_RANK[(row.attachment ?? "pending") as keyof typeof ATTACHMENT_RANK] ?? 0;
          if (ATTACHMENT_RANK[out.attachment] > have) {
            set("started", {
              receipt: JSON.stringify(out), thread_id: out.threadId, attachment: out.attachment,
              ...(row.reason_code === "receipt_conflict" ? { reason_code: row.reason_code, message: row.message } : {}),
            });
            db.prepare<[string, string]>("UPDATE staffing_launches SET attachment=? WHERE attempt_id=?").run(out.attachment, row.attempt_id);
            appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "attachment", actor: "Spawn Gate", data: { attemptId: row.attempt_id, attachment: out.attachment } });
          }
          return;
        }
        const fallback = "fallbackReason" in out && out.fallbackReason !== undefined ? safeText(out.fallbackReason) : null;
        const profile = binding.kind === "automatic" ? ("profileKey" in binding ? binding.profileKey : null) : binding.selection.kind === "profile" ? binding.selection.profileKey : null;
        const identity = launchIdentity(binding.builderInputs);
        set("started", { receipt: JSON.stringify(out), thread_id: out.threadId, attachment: out.attachment });
        db.prepare("INSERT OR IGNORE INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, catalog_revision, fallback_reason, attachment, created_at, env_kind, env_base_branch, task_sha256, brief_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(row.attempt_id, task.id, row.round_id, row.role, row.kind, profile, out.threadId, out.actual.tier, out.actual.providerId, out.actual.modelId, out.actual.effort, out.catalogRevision, fallback, out.attachment, now(), identity.envKind, identity.envBaseBranch, identity.taskSha256, identity.briefSha256);
        if ("selectionReason" in out) {
          db.prepare("UPDATE staffing_launches SET host_id=?, environment_id=?, family_key=? WHERE attempt_id=?")
            .run(out.actual.hostId, out.actual.environmentId, out.actual.familyKey, row.attempt_id);
        }
        // The role is started whatever state its round or choice is in now: the child exists.
        db.prepare<[string, string]>("UPDATE staffing_roles SET state='started' WHERE round_id=? AND role=?").run(row.round_id, row.role);
        appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "started", actor: "Spawn Gate", data: { attemptId: row.attempt_id, kind: row.kind, profile, threadId: out.threadId, actual: out.actual, catalogRevision: out.catalogRevision, fallbackReason: fallback, attachment: out.attachment } });
        if (fallback) appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "fallback", actor: "Spawn Gate", data: { attemptId: row.attempt_id, profile, reason: fallback, actual: out.actual } });
        comment(task.id, successorOf
          ? `Staffing: session @thread:${out.threadId} started as the successor for ${row.role}, replacing @thread:${successorOf.previousThreadId}.`
          : `Staffing: session @thread:${out.threadId} started as ${row.role}${profile ? ` (profile ${profile})` : ""}.`);
        if (successorOf) notify("successor", p.manager, "manager", `Successor start of the ${row.role} role on ${link}: Spawn Gate confirmed session ${out.threadId}, replacing ${successorOf.previousThreadId} (requested by ${binding.kind === "emergency" ? binding.actorThreadId : "?"}: ${successorOf.reason}). No action needed; the staffing log has the actual profile.`);
        else if (row.kind === "emergency") notify("emergency", p.manager, "manager", `Emergency start of the ${row.role} role on ${link}: Spawn Gate confirmed session ${out.threadId} (requested by ${binding.kind === "emergency" ? binding.actorThreadId : "?"}: ${binding.kind === "emergency" ? binding.reason : ""}). No action needed; the staffing log has the actual profile.`);
      } else if (out.status === "refused") {
        if (!open && row.state !== "unknown") return;
        set("refused", { reason_code: out.reasonCode, message: out.message });
        appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "refusal", actor: "Spawn Gate", data: { attemptId: row.attempt_id, kind: row.kind, code: out.reasonCode, message: out.message } });
        notify("refusal", toLead, "lead", successorOf
          ? `Spawn Gate refused the successor start of the ${row.role} role on ${link} before anything started (${out.reasonCode}): ${out.message} Nothing is retried. Fix the cause, then call work_board_staffing successor again with the current expectedRevision and previousAttemptId (bb work-board staffing show prints the role's revision and the launch attempt id; --json has both).`
          : `Spawn Gate refused the ${row.kind} start of the ${row.role} role on ${link} before anything started (${out.reasonCode}): ${out.message} Nothing is retried. After the cause is fixed, call work_board_staffing retry; if it cannot be fixed quickly, start it by hand with action emergency.`);
      } else if (out.status === "held" && out.reasonCode === "above_default_reason_required") {
        if (!open && !(protocol === 2 && row.state === "unknown")) return;
        set("reason_held", { reason_code: out.reasonCode, message: out.message });
        appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "hold", actor: "Spawn Gate", data: { attemptId: row.attempt_id, code: out.reasonCode, message: out.message } });
        notify("refusal", toLead, "lead", successorOf
          ? `The ${row.role} successor start on ${link} was held: the ${protocol === 2 ? "selection" : "profile"} is above the role default and needs a reason (above_default_reason_required). Nothing was started or admitted. Call work_board_staffing successor again with aboveDefaultReason (same ${protocol === 2 ? "pair" : "profile"}), the current expectedRevision and previousAttemptId.`
          : `The ${row.role} start on ${link} was held: the ${protocol === 2 ? "selection" : "profile"} is above the role default and needs a reason (above_default_reason_required). Nothing was started or admitted. Add aboveDefaultReason with action override (same ${protocol === 2 ? "pair" : "profile"}) and the start follows.`);
      } else if (out.status === "held") {
        if (!open && !(protocol === 2 && row.state === "unknown")) return;
        const logged = db.prepare<[string, string], { x: number }>("SELECT 1 AS x FROM staffing_events WHERE kind='hold' AND json_extract(data,'$.attemptId')=? AND json_extract(data,'$.code')=? LIMIT 1").get(row.attempt_id, out.reasonCode);
        if (!logged) appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "hold", actor: "Spawn Gate", data: { attemptId: row.attempt_id, code: out.reasonCode, message: out.message } });
        if (successorOf && !logged) notify("hold", toLead, "lead", `The successor start of the ${row.role} role on ${link} is held (${out.reasonCode}): ${out.message} Attempt ${row.attempt_id} keeps its place and is asked again when the barrier clears; do not call successor again (bb work-board staffing show has the state).`, out.reasonCode);
        set("cap_held", { reason_code: out.reasonCode, message: out.message });
      } else if (out.status === "unknown") {
        if (!open) return;
        appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "unknown", actor: "Spawn Gate", data: { attemptId: row.attempt_id, kind: row.kind, message: out.message } });
        notify("unknown", p.manager, "manager", `The ${label} start of the ${row.role} role on ${link} has an unknown outcome: ${out.message} A session may exist. It is reconciled by attempt ${row.attempt_id} and never started again; check the card's attachments before acting.`, "outcome");
        set("unknown", { reason_code: "unknown", message: out.message });
      } else if (out.status === "in_progress") {
        if (row.state === "claimed" || row.state === "in_progress") set("in_progress");
      }
    })();
    publish(task);
    return attemptById(db, attemptId);
  }

  /**
   * Queues an outcome notice once per attempt and step (never per recipient, so a change of lead or manager repeats nothing). With nobody to tell it keeps only the
   * existing record on the card and in the Staffing log, and the diagnostic says why.
   */
  function notifyAttempt(task: Task, project: Project, row: AttemptRow, n: { kind: string; key: string; to: string | null; none: "lead" | "manager"; text: string; step: string }) {
    const dedupKey = `${n.key}:${row.attempt_id}${n.step ? `#${n.step}` : ""}`;
    if (!n.to) return void logDecision(task, { projectId: project.id, taskId: task.id, kind: n.kind, role: row.role, identity: dedupKey, reason: `suppressed_no_${n.none}` });
    queueNotice(db, { projectId: project.id, taskId: task.id, taskKey: task.key, kind: n.kind, ref: { roundId: row.round_id, role: row.role }, dedupKey, legacyKey: `${n.key}:${row.attempt_id}:`, recipient: n.to, text: n.text });
  }
  const logDecision = (task: Pick<Task, "key">, d: Decision) => { if (recordDecision(db, d)) bb.log.info(`staffing reminder ${d.kind}${d.role ? `/${d.role}` : ""} on ${task.key}: ${d.reason}`); };

  /**
   * The single winner of a dispatch: an exact transition of the attempt from the state (and dispatch sequence) the caller read to `in_progress`, and only
   * when no dispatch of this process holds it. A caller whose read went stale, or that lost the race, gets undefined and sends nothing.
   */
  function begin(attemptId: string, from: "claimed" | "cap_held" | "in_progress", seq: number): AttemptRow | undefined {
    if (live.has(attemptId)) return undefined;
    const moved = db.prepare<[string, string, string, number]>("UPDATE staffing_attempts SET state='in_progress', dispatch_seq=dispatch_seq+1, updated_at=? WHERE attempt_id=? AND state=? AND dispatch_seq=?").run(now(), attemptId, from, seq).changes;
    if (!moved) return undefined;
    live.add(attemptId);
    return attemptById(db, attemptId);
  }

  /** Calls Spawn Gate once for a stored claim, as the single winner. A lost answer leaves the attempt in progress for reconciliation; a missing method fails closed. */
  async function dispatch(row: AttemptRow, from: "claimed" | "cap_held" | "in_progress" = row.state as "claimed"): Promise<AttemptRow> {
    // A recovered v1 automatic claim must pass today’s admission before it is sent.
    if (row.protocol === 1 && row.kind === "automatic" && from === "claimed") {
      const current = judge(row.attempt_id);
      if (current.status !== "ready") {
        if (current.status === "held" && current.reasonCode === "stale_claim") supersedeExact(row);
        return attemptById(db, row.attempt_id) ?? row;
      }
    }
    if (row.protocol === 2) {
      const current = await claimGetV2(row.attempt_id);
      if (current.status !== "ready") {
        if (current.status === "held" && current.reasonCode === "stale_claim") supersedeExact(row);
        return attemptById(db, row.attempt_id) ?? row;
      }
    }
    const won = begin(row.attempt_id, from, row.dispatch_seq);
    if (!won) return attemptById(db, row.attempt_id) ?? row;
    try {
      if (won.protocol === 2) {
        const binding = staffingBindingV2.parse(JSON.parse(won.binding));
        const catalog = await readCatalogV2(bb, binding.projectId).catch(() => null);
        db.prepare("UPDATE staffing_attempts SET hold_catalog_revision=? WHERE attempt_id=?").run(catalog?.revision ?? null, won.attempt_id);
        return settle(won.attempt_id, await startAttemptV2(bb, binding), 2) ?? won;
      }
      return settle(won.attempt_id, await startAttempt(bb, methodOf(won.kind), won.attempt_id)) ?? won;
    } catch (error) {
      if (won.protocol === 1 && isUnsupported(error)) return offline(won.attempt_id, errorMessage(error)) ?? won;
      bb.log.warn(`Staffing start of ${won.attempt_id} has no answer yet: ${errorMessage(error)}`);
      return attemptById(db, won.attempt_id) ?? won;
    } finally { live.delete(won.attempt_id); }
  }

  /** Spawn Gate cannot be reached: nothing was admitted. An automatic start is a confirmed local refusal; a manual one stays held with one actionable manager notice. */
  function offline(attemptId: string, detail: string): AttemptRow | undefined {
    const peek = attemptById(db, attemptId);
    if (!peek) return undefined;
    const task = store.tasks.getTask(peek.task_id)!;
    const project = store.tasks.getProject(task.projectId)!;
    const p = participants(task.id, project.id);
    const unsupported = "Spawn Gate does not answer the staffing contract; no session was started.";
    db.transaction(() => {
      // Only an attempt still awaiting its answer: never a superseded, started or settled one.
      const row = attemptById(db, attemptId)!;
      if (row.state !== "claimed" && row.state !== "in_progress") return;
      db.prepare<[string, string, string, string, string]>("UPDATE staffing_attempts SET state=?, reason_code=?, message=?, updated_at=? WHERE attempt_id=?")
        .run(row.kind === "automatic" ? "refused" : "offline_held", row.kind === "automatic" ? "unsupported" : "spawn_gate_unavailable", unsupported, now(), row.attempt_id);
      appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: row.kind === "automatic" ? "refusal" : "hold", actor: "Work Board", data: { attemptId: row.attempt_id, code: row.kind === "automatic" ? "unsupported" : "spawn_gate_unavailable", message: unsupported, detail } });
      const to = row.kind === "automatic" ? p.lead : p.manager;
      notifyAttempt(task, project, row, { kind: "refusal", key: "offline", to, none: row.kind === "automatic" ? "lead" : "manager", step: "",
        text: row.kind === "automatic"
          ? `The staffed start of the ${row.role} role on ${task.key} could not reach Spawn Gate (${detail}). Nothing started and nothing is retried. Start it by hand with work_board_staffing action emergency once Spawn Gate answers; a project that requires Spawn Gate admission cannot launch without it.`
          : `The ${successorLink(db, row.attempt_id) ? "successor" : "manual"} start of the ${row.role} role on ${task.key} is held: Spawn Gate is not reachable (${detail}). A project that requires Spawn Gate admission cannot launch without it, and Work Board does not bypass it. Restore Spawn Gate, then repeat the request; the log keeps this attempt.` });
    })();
    publish(task);
    return attemptById(db, attemptId);
  }

  // --- Reading a claim (called by Spawn Gate) ---

  /**
   * Everything a claim is read against, from Work Board's own records and with no await: the attempt, the card and project, the round and the
   * role's choice, every gate, the current parent and, for a manual start, the requester's authority. `ready` here means ready at this instant.
   */
  function judgeBinding<T extends ClaimBinding | StaffingBindingV2>(row: AttemptRow, binding: T) {
    const held = (reasonCode: HeldCode, message: string) => ({ status: "held" as const, binding, reasonCode, message });
    const task = store.tasks.getTask(row.task_id);
    const project = task && store.tasks.getProject(task.projectId);
    if (!task || !project || project.linkedBbProjectId !== binding.projectId) return held("stale_claim", "The card or its project no longer matches the claim.");
    if (!["claimed", "in_progress", "cap_held"].includes(row.state)) return held("stale_claim", `This attempt is ${row.state}.`);
    const round = openRound(db, task.id);
    const role = round && roleRow(db, round.id, row.role);
    if (!round || !role || round.id !== row.round_id || round.scope_epoch !== row.scope_epoch || role.revision !== row.role_revision || scopeEpoch(db, task.id) !== row.scope_epoch)
      return held("stale_claim", "The staffing round, its scope or the role's choice changed after this claim.");
    if (row.protocol === 2) {
      const current = db.prepare<[string], { protocol: number }>("SELECT protocol FROM staffing_projects WHERE project_id=?").get(project.id);
      if (current?.protocol !== 2 || round.protocol !== 2) return held("stale_claim", "Staffing v2 is not active for this round.");
    }
    // A successor is read against the launch it replaces: another launch since, or the replaced session attached again, ends or holds it. Only that one
    // session's stale attachment is passed, and only when the host had shown it gone at the request.
    const link = row.kind === "emergency" ? successorLink(db, row.attempt_id) : undefined;
    if (link) {
      if (lastLaunch(db, round.id, row.role)?.attempt_id !== link.previousAttemptId) return held("stale_claim", "The role's last launch changed after the successor was requested.");
      // An attachment that is not the one the request saw (none, or another one) is a re-attachment: the request is stale and ends, so detaching it again never revives it.
      const now = db.prepare<[string, string], { id: string; attached_at: string }>("SELECT id, attached_at FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, link.previousThreadId);
      if (now && (link.attachedRow?.id !== now.id || link.attachedRow.attachedAt !== now.attached_at))
        return held("stale_claim", `${link.previousThreadId} was attached to the card again after the successor was requested.`);
    }
    const gate = syncHold(task, project, row.role, link && { previousThreadId: link.previousThreadId, staleAttachment: link.staleAttachment }, binding.kind === "automatic");
    if (gate) return held(gate.code, gate.message);
    const p = participants(task.id, project.id);
    if (parentOf(p) !== binding.parentThreadId) return held("stale_claim", "The card's lead changed after this claim.");
    if (binding.kind === "emergency" && leadActor(binding.actorThreadId, p) === null) return held("stale_claim", "The requester no longer holds the lead steps.");
    if (binding.kind === "automatic") {
      const current = "profileKey" in binding
        ? role.agreed_profile === binding.profileKey
        : role.agreed_pair !== null && choiceLabel(staffingPair.parse(JSON.parse(role.agreed_pair))) === choiceLabel(binding.selection);
      if (role.state !== "agreed" || !current) {
        return held("stale_claim", "profileKey" in binding
          ? "The agreed profile changed after this claim."
          : "The agreed selection changed after this claim.");
      }
    }
    return { status: "ready" as const, binding };
  }

  function judge(attemptId: string) {
    const row = attemptById(db, attemptId);
    return row?.protocol === 1 ? judgeBinding(row, bindingOf(row)) : { status: "missing" as const };
  }

  function judgeV2(attemptId: string) {
    const row = attemptById(db, attemptId);
    if (row?.protocol !== 2) return { status: "missing" as const };
    const binding = staffingBindingV2.parse(JSON.parse(row.binding));
    if (binding.attemptId !== attemptId || attemptDigestV2(binding) !== row.expected_digest) {
      return { status: "missing" as const };
    }
    return judgeBinding(row, binding);
  }

  /**
   * The host's answer about the parent takes time, and the card can change meanwhile (a new lead, a revoked approval, a scope change). So the
   * claim is judged, the parent confirmed, and the claim judged again with no await before it returns: `ready` is never older than that last read.
   * Spawn Gate's last pre-admission call reaches this method, and the stored binding never changes, so this is the authority check.
   */
  async function claimWithParent<T extends ClaimBinding | StaffingBindingV2>(
    attemptId: string, read: (id: string) => ReturnType<typeof judgeBinding<T>> | { status: "missing" },
  ) {
    const first = read(attemptId);
    if (first.status !== "ready") return first;
    const parent = await parentHold(first.binding.parentThreadId);
    const latest = read(attemptId);
    if (latest.status !== "ready") return latest;
    if (parent) return { status: "held" as const, binding: latest.binding, reasonCode: parent.code, message: parent.message };
    return latest;
  }

  const claimGet = (attemptId: string) => claimWithParent(attemptId, judge);
  const claimGetV2 = (attemptId: string) => claimWithParent(attemptId, judgeV2);

  // --- The sweep: launches, reconciliation, reminders, outcomes ---

  const enabledProjects = () => db.prepare<[], { project_id: string }>("SELECT project_id FROM staffing_projects WHERE enabled=1").all().map((row) => row.project_id);

  /** Moves an attempt to superseded only from the exact state and dispatch sequence a caller read, and never while a dispatch of this process holds it. */
  function supersedeExact(row: AttemptRow): void {
    if (live.has(row.attempt_id)) return;
    db.prepare<[string, string, string, number]>("UPDATE staffing_attempts SET state='superseded', updated_at=? WHERE attempt_id=? AND state=? AND dispatch_seq=?").run(now(), row.attempt_id, row.state, row.dispatch_seq);
  }

  async function recheckV2Hold(row: AttemptRow, explicitRetry = false) {
    const verdict = await claimGetV2(row.attempt_id);
    if (verdict.status !== "ready") {
      if (verdict.status === "held" && verdict.reasonCode === "stale_claim") supersedeExact(row);
      return;
    }
    const age = Date.now() - Date.parse(row.updated_at);
    if (!explicitRetry && row.reason_code !== "project_active_card_limit" && age < 60_000) return;
    const revisionOnly = row.reason_code === "catalog_empty" || row.reason_code === "no_eligible_selection";
    if (revisionOnly && !explicitRetry) {
      const catalog = await readCatalogV2(bb, verdict.binding.projectId);
      if (row.hold_catalog_revision === null) {
        // The catalog read before dispatch failed. Record the first verified
        // revision as the baseline, without assuming the policy changed.
        db.prepare("UPDATE staffing_attempts SET hold_catalog_revision=? WHERE attempt_id=? AND state='cap_held' AND dispatch_seq=? AND hold_catalog_revision IS NULL")
          .run(catalog.revision, row.attempt_id, row.dispatch_seq);
        return;
      }
      if (catalog.revision === row.hold_catalog_revision) return;
    }
    await dispatch(row, "cap_held");
  }

  async function reconcile() {
    const rows = db.prepare<[], AttemptRow>("SELECT * FROM staffing_attempts WHERE (state IN ('claimed','in_progress','unknown','cap_held') OR (state='started' AND attachment IN ('pending','unconfirmed'))) ORDER BY rowid").all();
    for (const row of rows) {
      // A dispatch of this process owns its attempt until it answers: nothing here may read it as missing or replay it.
      if (live.has(row.attempt_id)) continue;
      try {
        if (row.state === "claimed") { await dispatch(row, "claimed"); continue; }
        if (row.protocol === 2) {
          if (row.state !== "cap_held") {
            settle(row.attempt_id, await readOutcomeV2(bb, row.attempt_id), 2);
            continue;
          }
          await recheckV2Hold(row);
          continue;
        }
        if (row.state === "cap_held") {
          // The same attempt id is asked again only while its claim is still ready; an unchanged cap hold sends no notice.
          const ready = await claimGet(row.attempt_id);
          if (ready.status === "ready") await dispatch(row, "cap_held");
          else if (ready.status === "held" && ready.reasonCode === "stale_claim") supersedeExact(row);
          continue;
        }
        const out = await readOutcome(bb, row.attempt_id);
        if (out.attemptId === row.attempt_id && out.status === "missing") {
          // Spawn Gate has no record of it. Only an attempt still in progress, still ready, and not held by a live dispatch is replayed (same id, which the wire
          // answers from its receipt); a revoked claim ends it; an unknown attempt is never replayed. The replay itself is the exact transition from what was read.
          if (row.state !== "in_progress" || live.has(row.attempt_id)) continue;
          const verdict = judge(row.attempt_id);
          if (verdict.status === "ready") await dispatch(row, "in_progress");
          else if (verdict.status === "held" && verdict.reasonCode === "stale_claim") supersedeExact(row);
          continue;
        }
        settle(row.attempt_id, out);
      } catch (error) {
        bb.log.warn(`Staffing attempt ${row.attempt_id} could not be reconciled yet: ${errorMessage(error)}`);
      }
    }
  }

  /** A started child the host no longer has (archived, deleted, missing) no longer fences its role, though it never confirmed its attachment. */
  async function releaseFences() {
    const rows = db.prepare<[], { attempt_id: string; thread_id: string }>("SELECT attempt_id, thread_id FROM staffing_launches WHERE attachment IN ('pending','unconfirmed') AND fence_released_at IS NULL").all();
    for (const { attempt_id: attemptId, thread_id: threadId } of rows) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        if (thread.archivedAt == null && thread.deletedAt == null) continue;
      } catch (error) {
        if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "thread_not_found") continue;
      }
      db.prepare<[string, string]>("UPDATE staffing_launches SET fence_released_at=? WHERE attempt_id=?").run(now(), attemptId);
    }
  }

  async function launches() {
    for (const projectId of enabledProjects()) {
      const project = store.tasks.getProject(projectId);
      if (!project?.linkedBbProjectId) continue;
      const rounds = db.prepare<[string], RoundRow>("SELECT r.* FROM staffing_rounds r JOIN tasks t ON t.id=r.task_id WHERE t.project_id=? AND r.state='open'").all(projectId);
      for (const round of rounds) {
        const task = store.tasks.getTask(round.task_id);
        if (!task) continue;
        const roles = db.prepare<[string], RoleRow>("SELECT * FROM staffing_roles WHERE round_id=? AND state='agreed'").all(round.id);
        for (const row of roles) {
          try {
            if (openAttempt(db, task.id, row.role)) continue;
            const latest = latestAttempt(db, task.id, row.role, "automatic");
            // A refusal or hold consumed the attempt of this choice; a new revision (edit, override or retry) allows the next one.
            // (Only an attempt of this round: an earlier round's attempt of the same role consumed nothing here.)
            if (latest && latest.round_id === row.round_id && latest.role_revision === row.revision && latest.state !== "superseded") continue;
            const gate = syncHold(task, project, row.role, undefined, true);
            // A live holder fulfils the role only when its launch receipt confirms the agreed variant; any other holder leaves the role agreed (the view and a reminder say why).
            if (gate?.code === "role_filled" && !gate.child) { markFulfilled(task, row, gate.message); continue; }
            if (gate) continue;
            const p = participants(task.id, project.id);
            if (await parentHold(parentOf(p))) continue;
            const inputs = inputsOf(row);
            if (!inputs || roleChoice(row, "agreed") === null) continue;
            const attempt = db.transaction(() => {
              const fresh = roleRow(db, round.id, row.role);
              const current = openRound(db, task.id);
              if (!fresh || !current || current.id !== round.id || fresh.revision !== row.revision || fresh.state !== "agreed" || openAttempt(db, task.id, row.role)) return null;
              // The role may have been held again while the parent was confirmed: the occupancy is read once more as the attempt is created.
              if (syncHold(task, project, row.role, undefined, true)) return null;
              const choice = roleChoice(fresh, "agreed");
              const parent = parentOf(participants(task.id, project.id));
              if (!choice || !parent || (typeof choice === "string" ? 1 : 2) !== current.protocol || current.protocol !== protocolOf(project.id)) return null;
              const selected = typeof choice === "string" ? { profileKey: choice } : { selection: choice };
              return claim(task, project, current, fresh, parent, { kind: "automatic", ...selected }, inputs, fresh.above_default_reason);
            })();
            if (attempt) await dispatch(attempt);
          } catch (error) {
            bb.log.warn(`Staffing launch of ${task.key} ${row.role} failed before dispatch: ${errorMessage(error)}`);
          }
        }
      }
    }
  }

  /** Counts the role as fulfilled only when every live holder's launch receipt confirms the agreed variant, read again inside the transaction. */
  function markFulfilled(task: Task, row: RoleRow, detail: string) {
    const done = db.transaction(() => {
      const fresh = roleRow(db, row.round_id, row.role);
      if (!fresh || fresh.state !== "agreed" || fresh.revision !== row.revision || openRound(db, task.id)?.id !== row.round_id) return false;
      const checks = holderChecks(db, task.id, fresh);
      if (!allMatch(checks)) return false;
      db.prepare<[string, string]>("UPDATE staffing_roles SET state='fulfilled' WHERE round_id=? AND role=? AND state='agreed'").run(row.round_id, row.role);
      bumpRound(db, row.round_id);
      appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "fulfilled_elsewhere", actor: "Work Board", data: { detail, holders: checks.map((check) => check.threadId) } });
      return true;
    })();
    if (done) publish(task);
  }

  /** A role an older version counted as fulfilled by a session that provably ran another variant is agreed again, with its choice and inputs kept. */
  function reopenMistaken() {
    const rows = db.prepare<[], { round_id: string; task_id: string; role: LaunchRole }>(`SELECT x.round_id, r.task_id, x.role FROM staffing_roles x JOIN staffing_rounds r ON r.id=x.round_id
      JOIN tasks t ON t.id=r.task_id JOIN staffing_projects p ON p.project_id=t.project_id WHERE r.state='open' AND x.state='fulfilled' AND p.enabled=1 AND t.archived_at IS NULL`).all();
    for (const seen of rows) {
      const task = store.tasks.getTask(seen.task_id);
      const project = task && store.tasks.getProject(task.projectId);
      if (!task || !project || task.archivedAt || isClosedStatus(project, task.status)) continue;
      const done = db.transaction(() => {
        const row = roleRow(db, seen.round_id, seen.role);
        if (!row || row.state !== "fulfilled" || openRound(db, task.id)?.id !== seen.round_id) return false;
        const proof = fulfilmentProof(db, task.id, row);
        if (proof.state !== "wrong") return false;
        db.prepare<[string, string]>("UPDATE staffing_roles SET state='agreed' WHERE round_id=? AND role=? AND state='fulfilled'").run(row.round_id, row.role);
        bumpRole(db, row.round_id, row.role);
        const bad = proof.checks.filter((check) => check.verdict === "mismatch");
        appendEvent(db, { taskId: task.id, roundId: row.round_id, role: row.role, kind: "fulfillment_reopened", actor: "Work Board",
          data: { detail: safeText(bad.map((check) => `${check.threadId} was launched as ${check.actual}`).join("; ")), holders: proof.checks.map((check) => check.threadId) } });
        return true;
      })();
      if (done) publish(task);
    }
  }

  /** Whether the thread is live on the host right now (a failed read counts as not live, and asks again on the next sweep). */
  async function threadLive(threadId: string): Promise<boolean> {
    try { return (await firstReachable(bb, [threadId], {}, true, false)) === threadId; } catch { return false; }
  }

  /**
   * The reminder for a card with an approved plan and no round: only when staffing was turned on before that approval, only to the current lead, and
   * once per card and scope whoever the lead is. Cards approved earlier stay open for a manual declaration from the Staffing tab. The checks run again
   * right before the queue write, after the host answered whether the lead is live.
   */
  async function declareReminder(taskId: string, projectId: string, liveLeads: Map<string, boolean>) {
    const epoch = scopeEpoch(db, taskId);
    const identity = `declare:${taskId}:${epoch}`;
    /** The reason the reminder is not due now, null when it is due for this lead. */
    const hold = (lead: string | null): string | null => {
      const task = store.tasks.getTask(taskId);
      const project = store.tasks.getProject(projectId);
      if (!task || !project || task.archivedAt || isClosedStatus(project, task.status) || !isEnabled(db, projectId) || scopeEpoch(db, taskId) !== epoch || openRound(db, taskId)) return "stale";
      const verdict = declareVerdict(db, taskId, projectId);
      if (verdict !== "ok") return `suppressed_${verdict}`;
      const current = participants(taskId, projectId).lead;
      if (!current) return "suppressed_no_lead";
      return lead !== null && current !== lead ? "stale" : null;
    };
    const decision = (reason: string): Decision => ({ projectId, taskId, kind: "declare", role: "", identity, reason });
    const task = store.tasks.getTask(taskId)!;
    // A reminder already delivered, uncertain or waiting for this lead needs nothing more, whatever the card looks like now.
    const lead = participants(taskId, projectId).lead;
    if (lead && noticeStatus(db, identity, lead) !== "none") return;
    if (!lead && noticeStatus(db, identity, "") === "consumed") return;
    const first = hold(null);
    if (first) return first === "stale" ? undefined : logDecision(task, decision(first));
    if (!liveLeads.has(lead!)) liveLeads.set(lead!, await threadLive(lead!));
    if (!liveLeads.get(lead!)) return logDecision(task, decision("suppressed_lead_unreachable"));
    const again = hold(lead);
    if (again) return again === "stale" ? undefined : logDecision(task, decision(again));
    queueNotice(db, { projectId, taskId, taskKey: task.key, delayMs: REMINDER_MS, kind: "declare", ref: { scopeEpoch: epoch }, dedupKey: identity, recipient: lead!,
      text: `${task.key} has an approved plan, but its launch roles are not declared. Declare the roles this card needs (executor, designer, QA) with work_board_staffing action declare; each role then gets a lead and a planner proposal.` });
  }

  /** Queues the 30-minute reminder of each missing step once; the notice waits its delay and is canceled if the step is taken first. */
  async function reminders() {
    const liveLeads = new Map<string, boolean>();
    for (const projectId of enabledProjects()) {
      const project = store.tasks.getProject(projectId);
      if (!project) continue;
      const tasks = db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id=? AND archived_at IS NULL").all(projectId);
      for (const { id } of tasks) {
        const task = store.tasks.getTask(id);
        if (!task || isClosedStatus(project, task.status)) continue;
        const p = participants(task.id, project.id);
        // The lead steps belong to the attached lead alone: with none, nobody is told and the Staffing tab shows what is missing.
        const lead = p.lead;
        const common = { projectId, taskId: task.id, taskKey: task.key, delayMs: REMINDER_MS };
        const round = openRound(db, task.id);
        const plan = planOf(task.id);
        if (!round) {
          if (plan?.state === "approved") await declareReminder(task.id, projectId, liveLeads);
          continue;
        }
        const planner = boundPlanner(round, p);
        // One reminder per round, role, revision and holder set when a live holder is not confirmed to run the agreed variant.
        for (const row of db.prepare<[string], RoleRow>("SELECT * FROM staffing_roles WHERE round_id=? AND state='agreed'").all(round.id)) {
          const checks = holderChecks(db, task.id, row).filter((check) => check.verdict !== "match");
          const gate = syncHold(task, project, row.role, undefined, true);
          const text = holderDiagnosis(row, checks, alsoInTheWay(task, row, gate));
          if (!text) continue;
          const holders = checks.map((check) => check.threadId).join(",");
          const identity = `holder_variant:${round.id}:${row.role}:${row.revision}:${holders}`;
          // Only while the holder is what decides admission: another gate (or a fence) in the way says nothing the lead can act on yet.
          if (!(gate?.code === "role_filled" && !gate.child)) { logDecision(task, { projectId, taskId: task.id, kind: "holder_variant", role: row.role, identity, reason: `suppressed_${gate?.code ?? "not_blocking"}` }); continue; }
          if (lead) queueNotice(db, { ...common, kind: "holder_variant", ref: { roundId: round.id, role: row.role, revision: row.revision, holders }, dedupKey: identity, recipient: lead, text: `${task.key}: ${safeText(text)}` });
          else if (noticeStatus(db, identity, "") !== "consumed") logDecision(task, { projectId, taskId: task.id, kind: "holder_variant", role: row.role, identity, reason: "suppressed_no_lead" });
        }
        for (const row of db.prepare<[string], RoleRow>("SELECT * FROM staffing_roles WHERE round_id=? AND state='waiting'").all(round.id)) {
          const ref = { roundId: round.id, role: row.role, revision: row.revision };
          const none = (kind: string, identity: string, reason: string) => logDecision(task, { projectId, taskId: task.id, kind, role: row.role, identity, reason });
          if (!roleChoice(row, "lead")) {
            const identity = `lead_proposal:${round.id}:${row.role}`;
            if (lead) queueNotice(db, { ...common, kind: "lead_proposal", ref, dedupKey: identity, recipient: lead, text: `${task.key} needs the lead's ${round.protocol === 2 ? "strength and effort" : "profile"} proposal for the ${row.role} role. Look at the card and the limits, then call work_board_staffing action propose with a catalog ${round.protocol === 2 ? "pair" : "profile"}, a short reason and the builder inputs.` });
            else if (noticeStatus(db, identity, "") !== "consumed") none("lead_proposal", identity, "suppressed_no_lead");
          }
          if (!roleChoice(row, "planner") && plan) {
            const identity = `planner_proposal:${round.id}:${row.role}`;
            if (planner) queueNotice(db, { ...common, kind: "planner_proposal", ref, dedupKey: identity, recipient: planner, text: `${task.key} has a plan, and the ${row.role} role still needs the planner's ${round.protocol === 2 ? "strength and effort" : "profile"} proposal. Call work_board_staffing action propose with a catalog ${round.protocol === 2 ? "pair" : "profile"} and a short reason.` });
            // No planner can be bound: no session owns this step and the manager is not told; the Staffing tab shows it.
            else none("setup", `setup:${round.id}:${row.role}`, "suppressed_no_planner");
          }
          const selectedLead = roleChoice(row, "lead");
          const selectedPlanner = roleChoice(row, "planner");
          if (selectedLead && selectedPlanner && choiceLabel(selectedLead) !== choiceLabel(selectedPlanner)) {
            const identity = `mismatch:${round.id}:${row.role}:${row.revision}`;
            if (lead) queueNotice(db, { ...common, kind: "mismatch", ref, dedupKey: identity, legacyKey: `${identity}:`, recipient: lead, text: `The proposals for the ${row.role} role on ${task.key} differ (lead ${choiceLabel(selectedLead)}, planner ${choiceLabel(selectedPlanner)}). Settle it with work_board_staffing action decide (expectedRevision ${row.revision}).` });
            else if (noticeStatus(db, identity, "") !== "consumed") none("mismatch", identity, "suppressed_no_lead");
          }
        }
      }
    }
  }

  async function redeclareAfterCutover() {
    const rows = db.prepare<[], { task_id: string; project_id: string; round_id: string }>(`
      SELECT r.task_id, t.project_id, r.id AS round_id FROM staffing_rounds r
      JOIN tasks t ON t.id=r.task_id JOIN staffing_projects p ON p.project_id=t.project_id
      WHERE p.enabled=1 AND p.protocol=2 AND t.archived_at IS NULL AND r.state='superseded'
        AND EXISTS (SELECT 1 FROM staffing_events e WHERE e.task_id=t.id AND e.round_id=r.id AND e.kind='superseded' AND json_extract(e.data,'$.cause')='protocol_switch')
        AND NOT EXISTS (SELECT 1 FROM staffing_rounds next WHERE next.task_id=t.id AND next.protocol=2)`).all();
    for (const row of rows) {
      const task = store.tasks.getTask(row.task_id);
      const project = store.tasks.getProject(row.project_id);
      if (!task || !project || isClosedStatus(project, task.status)) continue;
      const lead = participants(task.id, project.id).lead;
      if (!lead || !await threadLive(lead)) continue;
      if (participants(task.id, project.id).lead !== lead || openRound(db, task.id)) continue;
      queueNotice(db, { projectId: project.id, taskId: task.id, taskKey: task.key, kind: "v2_redeclare",
        ref: { roundId: row.round_id }, dedupKey: `v2_redeclare:${row.round_id}`, recipient: lead, delayMs: 0,
        text: `Staffing v2 is active for ${project.prefix}. Declare fresh launch roles for ${task.key} and propose strength and effort. The previous profile agreement is in history.` });
    }
  }

  async function outcomes() {
    // Eligibility is decided in the query, before the batch limit, so rows that need nothing never crowd out rows that do: a Done launch with no
    // outcome yet comes first; then a still-open reading (partial or unavailable cost) of a launch inside the refresh window, the one looked at
    // longest ago first and not again within the recheck wait. Every look is stamped, so unchanged readings take turns.
    const launches = db.prepare<[string, string], Record<string, string>>(`SELECT l.* FROM staffing_launches l JOIN tasks t ON t.id=l.task_id
      WHERE ${isDoneIn("t")} AND (
        NOT EXISTS (SELECT 1 FROM staffing_outcomes o WHERE o.attempt_id=l.attempt_id)
        OR (l.created_at >= ? AND (l.outcome_checked_at IS NULL OR l.outcome_checked_at <= ?) AND EXISTS (
          SELECT 1 FROM staffing_outcomes o WHERE o.attempt_id=l.attempt_id AND o.version=(SELECT MAX(version) FROM staffing_outcomes WHERE attempt_id=l.attempt_id)
            AND NOT (json_type(o.data, '$.cost.usd') IN ('integer','real') AND json_extract(o.data, '$.cost.partial') = 0))))
      ORDER BY NOT EXISTS (SELECT 1 FROM staffing_outcomes o WHERE o.attempt_id=l.attempt_id) DESC, l.outcome_checked_at IS NOT NULL, l.outcome_checked_at, l.created_at, l.attempt_id LIMIT 20`)
      .all(new Date(Date.now() - OUTCOME_REFRESH_MS).toISOString(), new Date(Date.now() - staffingTimeouts.outcomeRecheckMs).toISOString());
    for (const launch of launches) {
      const latest = db.prepare<[string], { version: number; data: string; created_at: string }>("SELECT version, data, created_at FROM staffing_outcomes WHERE attempt_id=? ORDER BY version DESC LIMIT 1").get(launch.attempt_id!);
      const previous = latest ? (JSON.parse(latest.data) as { cost: { usd?: number | null; partial?: boolean } }) : undefined;
      const stamp = () => db.prepare<[string, string]>("UPDATE staffing_launches SET outcome_checked_at=? WHERE attempt_id=?").run(now(), launch.attempt_id!);
      const cost = await childCost(bb, launch.thread_id!);
      const reviews = db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM task_plan_reviews WHERE task_id=?").get(launch.task_id!)!.n;
      const data = {
        role: launch.role, profileKey: launch.profile_key ?? null, threadId: launch.thread_id,
        actual: { tier: launch.tier ?? null, providerId: launch.provider_id, modelId: launch.model_id, effort: launch.effort },
        observedAt: now(), cost,
        reviewRounds: { value: reviews, scope: "card", note: "Plan review rounds observed on the whole card, not this role alone." },
        defects: { unavailable: true, reason: "No explicitly linked post-merge defect evidence is recorded for this child." },
        sources: ["tokenomos costs.sum", "work-board plan reviews"],
      };
      if (previous && JSON.stringify(previous.cost) === JSON.stringify(cost)) { stamp(); continue; }
      db.transaction(() => {
        stamp();
        const version = (latest?.version ?? 0) + 1;
        db.prepare("INSERT INTO staffing_outcomes(attempt_id, task_id, version, data, created_at) VALUES (?, ?, ?, ?, ?)").run(launch.attempt_id, launch.task_id, version, JSON.stringify(data), now());
        appendEvent(db, { taskId: launch.task_id!, roundId: launch.round_id!, role: launch.role!, kind: version === 1 ? "outcome" : "outcome_update", actor: "Work Board", data: { attemptId: launch.attempt_id, version, cost, reviewRounds: data.reviewRounds } });
      })();
    }
  }

  const chains = new WeakMap<BbPluginApi, Promise<unknown>>();
  /** One pass at a time. Every step is isolated: a failed read of one card never stops the others. */
  function sweep(): Promise<void> {
    const step = async (name: string, action: () => unknown) => { try { await action(); } catch (error) { bb.log.warn(`Staffing ${name} failed: ${errorMessage(error)}`); } };
    const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
      await step("reconcile", reconcile);
      await step("fences", releaseFences);
      await step("fulfilled marks", reopenMistaken);
      await step("launches", launches);
      await step("stale notices", () => cancelStaleNotices(db));
      await step("reminders", reminders);
      await step("v2 declarations", redeclareAfterCutover);
      await step("catalog notices", observeCatalogs);
      await step("outcomes", outcomes);
      await step("notices", async () => { cancelStaleNotices(db); cancelUnadmittedHolderNotices(); await drainStaffingNotices(bb); });
      await step("delivery diagnostics", () => syncDeliveryDecisions(db));
    });
    chains.set(bb, run.catch(() => undefined));
    return run;
  }

  // --- Reading and the setting ---

  /** What stands in the way of a start besides the holders: another gate now, or a child that is not attached yet and fences the role. */
  function alsoInTheWay(task: Task, row: RoleRow, gate: Hold | null): string[] {
    const also: string[] = [];
    if (gate && !(gate.code === "role_filled" && !gate.child)) also.push(`${gate.code}: ${gate.message}`);
    const children = unresolvedChildren(db, task.id, row.role);
    if (children.length && !gate?.child) also.push(`${children.join(", ")} was started for this role and is not attached yet; it fences the role until it is resolved.`);
    return also;
  }

  /** A queued holder reminder is withdrawn while another gate, not the holder, decides whether the role can start. */
  function cancelUnadmittedHolderNotices() {
    const rows = db.prepare<[], { notice_id: string; task_id: string; ref: string }>("SELECT notice_id, task_id, ref FROM staffing_notices WHERE kind='holder_variant' AND state IN ('pending','failed_on_card')").all();
    for (const row of rows) {
      const task = store.tasks.getTask(row.task_id);
      const project = task && store.tasks.getProject(task.projectId);
      const gate = task && project ? syncHold(task, project, (JSON.parse(row.ref) as { role: LaunchRole }).role, undefined, true) : null;
      if (!(gate?.code === "role_filled" && !gate.child)) db.prepare<[string]>("UPDATE staffing_notices SET state='canceled', next_at=NULL WHERE notice_id=?").run(row.notice_id);
    }
  }

  function view(taskId: string): StaffingView {
    const task = store.tasks.getTask(taskId) ?? refuse("Task not found");
    const project = store.tasks.getProject(task.projectId)!;
    const enabled = isEnabled(db, project.id);
    const p = participants(task.id, project.id);
    const history = hasStaffingHistory(db, task.id);
    const rounds = roundViews(db, task.id, (round, role) => {
      const attempt = latestAttempt(db, task.id, role.role);
      if (attempt?.reason_code === "receipt_conflict") return { code: "receipt_conflict", message: safeText(attempt.message ?? "") };
      // A started role shows its latest successor request until it starts, ends or is replaced: held, refused, unknown or waiting for Spawn Gate.
      if (role.state === "started") {
        if (!attempt || attempt.round_id !== round.id || !["claimed", "in_progress", "cap_held", "unknown", "reason_held", "offline_held", "refused"].includes(attempt.state) || !successorLink(db, attempt.attempt_id)) return null;
        const what = attempt.state === "unknown" ? "has an unknown outcome; a session may exist and attempt " + attempt.attempt_id + " is reconciled by id" : attempt.state.replace("_", " ");
        return { code: attempt.reason_code ?? attempt.state, message: safeText(`Successor start ${what}${attempt.message && attempt.state !== "unknown" ? `: ${attempt.message}` : ""}`) };
      }
      if (role.state === "fulfilled") {
        const proof = fulfilmentProof(db, task.id, role);
        return proof.state === "proven" ? null : { code: "fulfillment_unverified", message: proof.state === "wrong"
          ? safeText(`A session counted for this role was launched as another variant (${proof.checks.filter((check) => check.verdict === "mismatch").map((check) => `${check.threadId}: ${check.actual}`).join("; ")}); the role is agreed again on the next pass.`)
          : "The role was counted as fulfilled by an earlier session whose launched variant is not confirmed (no launch receipt for this card and role). Nothing starts by itself: once the role is free, the lead or the manager calls retry with a reason to start the agreed variant." };
      }
      if (role.state !== "agreed") return null;
      const hold = syncHold(task, project, role.role, undefined, true);
      // A live holder that is not confirmed to run the agreed variant is explained together with whatever else stands in the way of a start.
      const bad = holderChecks(db, task.id, role).filter((check) => check.verdict !== "match");
      if (bad.length) return { code: hold?.code ?? "role_filled", message: safeText(holderDiagnosis(role, bad, alsoInTheWay(task, role, hold))!) };
      if (hold) return { code: hold.code, message: hold.message };
      return attempt?.protocol === 2 && attempt.round_id === round.id && attempt.role_revision === role.revision &&
        (attempt.state === "cap_held" || attempt.state === "reason_held") && attempt.reason_code
        ? { code: attempt.reason_code, message: safeText(attempt.message ?? "") } : null;
    });
    const open = rounds.find((round) => round.state === "open");
    return {
      taskId: task.id, key: task.key, enabled, visible: enabled || history, leadThread: p.lead, manager: p.manager, plannerThread: boundPlanner(openRound(db, task.id), p),
      missingDeclaration: enabled && !open && planOf(task.id)?.state === "approved" && !isClosedStatus(project, task.status) && !task.archivedAt,
      rounds,
      outcomes: db.prepare<[string], { attempt_id: string; version: number; data: string; created_at: string }>("SELECT * FROM staffing_outcomes WHERE task_id=? ORDER BY attempt_id, version").all(task.id)
        .map((row) => ({ attemptId: row.attempt_id, version: row.version, data: JSON.parse(row.data) as Record<string, unknown>, createdAt: row.created_at })),
    };
  }

  /** The one entry for every agent write. The caller is the thread the host verified, never a field of the input. */
  async function act(caller: string, input: StaffingToolInput): Promise<string> {
    const result = await (async () => {
      switch (input.action) {
        case "declare": return declare(caller, input);
        case "select_planner": return selectPlanner(caller, input);
        case "propose": return propose(caller, input);
        case "decide": return decide(caller, input);
        case "override": return override(caller, input);
        case "retry": return retry(caller, input);
        case "emergency": return emergency(caller, input);
        case "successor": return successor(caller, input);
      }
    })();
    publish(result.task);
    void sweep().catch(() => undefined);
    return result.text;
  }

  /** `settleOutcome` is the settlement step on its own, exposed so a test can deliver a late, repeated or stale answer. */
  return { act, claimGet, claimGetV2, sweep, view, setting, settingOf, activateV2, settleOutcome: settle, eventsOf: (taskId: string) => eventsOf(db, taskId) };
}

export type StaffingService = ReturnType<typeof staffingService>;
export type { ClaimBinding };
