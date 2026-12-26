import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishTasksChanged } from "../api";
import { OccupancyProofRefusal, ProjectLimitRefusal, cardWorkLinkSql, precheckGateStart, projectHold, queueAdmission, startsOnlyAt } from "../active-limit/admission";
import { startCap, type StartCap } from "../active-limit/started";
import { getAttemptByLaunch, isUnresolved, openGateAttemptOf } from "../active-limit/gate-store";
import { computeOccupancy, readWorkFacts, type WorkFacts } from "../active-limit/occupancy";
import { getLimit, openReservationOf } from "../active-limit/store";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { callStartV2, isDefiniteRefusal, isRetryableRefusal, reasonCodeOf } from "../schedule/policy";
import { startArgsSetting } from "../schedule/service";
import { activeStart, bindAutoChild, cardFacts, claimAutoUnassignedStart, getStartByLaunchId, latestAutoUnassignedForStay, recordOutcome } from "../schedule/store";
import { nextStep } from "../pipeline/state";
import { errorMessage } from "../shared/errors";
import { returnPass } from "../pause/return-pass";
import { boosted, clearUnready, dispatchOrder, hasReturns, markUnready, returnProjects, unreadClears } from "../pause/returners";
import { SessionEnvironmentGoneError, assertSessionDeliverable } from "../steer";
import { autoDispatchEnabled } from "./auto-settings";
import { AUTO_UNASSIGNED_RETRY_MS, autoCardBlock, hasCurrentLead, unassignedCandidateSkip, unassignedHeadHold } from "./auto-eligibility";
import { prepareUnassignedBuilderArgs, resolveAutoPlacement, verifyAutoManager } from "./auto-unassigned";
import { invalidateHostCapacity } from "./capacity";
import { AutoSelectionChanged, UNREAD_CLEARS, startQueuedCard, type AutoStart } from "./executor-start";
import { cardWait, parkedLead, readLeadRest, returnedParked } from "./parked-lead";
import { leadDeliveryHeld, unsettledQueueDelivery } from "./queue-starts";
import { inspectStartEligibility } from "./start-eligibility";
import { recordHeld } from "./start-queue";
import { currentStay, managerOf, projectRows, renewStay, START_QUEUE } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Host = { facts: WorkFacts; verified: boolean };
/** The planning step an unassigned start launches, with its run; null launches the lead. */
const planningStep = (db: Database, taskId: string) => {
  const next = nextStep(db, taskId);
  return next?.kind === "step" ? { step: next.step, run: next.run } : null;
};

/** The actor an automatic start is recorded under. */
export const AUTO_ACTOR = "Work Board";
const MAX_STARTS_PER_PASS = 8;
const MAX_RESCANS = 4;

/** One queue row as the pass saw it, with the stay it was in: the signature a claim compares again inside its transaction. */
type Seen = { taskId: string; threadId: string; stay: string | null };
const queueRevision = (db: Database, projectId: string): number => db.prepare<[string], { revision: number }>("SELECT revision FROM task_queue_revisions WHERE project_id=?").get(projectId)?.revision ?? 0;

type LeadState = "free" | "busy" | "unproven";

/**
 * Whether the lead can take another card: no other card of this project holds a slot attributable to it (a current lead link or a worker link of that session, or an earlier send to it that is
 * still in flight or held, even before its link exists). A historical lead, an unrelated holder and a parked idle Backlog card never make it busy. Attribution that could not be settled is
 * never taken as proof that the lead is free.
 */
export function leadState(db: Database, projectId: string, leadThread: string, taskId: string, host: Host, nowMs = Date.now()): LeadState {
  if (leadDeliveryHeld(db, leadThread, taskId, projectId)) return "busy";
  const occupancy = computeOccupancy(db, projectId, host.facts, host.verified, nowMs);
  const linked = db.prepare<[string, string], { one: number }>(`SELECT 1 AS one FROM task_threads x WHERE x.task_id=? AND x.thread_id=? AND x.live_status NOT IN ('completed','failed') AND ${cardWorkLinkSql("x")}`);
  if (occupancy.holders.some((holder) => holder.taskId !== taskId && linked.get(holder.taskId, leadThread))) return "busy";
  if (occupancy.unresolvedTaskIds.some((id) => id !== taskId && linked.get(id, leadThread))) return "unproven";
  return host.verified ? "free" : "unproven";
}

/** Reachability uses the same conservative checks for dispatch and queue display. */
export async function leadReachability(bb: BbPluginApi, threadId: string): Promise<"yes" | "no" | "unknown"> {
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") return "no";
    try { await assertSessionDeliverable(bb, thread.id, thread); return "yes"; }
    catch (error) { return error instanceof SessionEnvironmentGoneError ? "no" : "unknown"; }
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "no" : "unknown";
  }
}

// Per-host serialization across projects so capacity checks and automatic unassigned launches on the same host never race each other.
const hostLocks = new WeakMap<BbPluginApi, Map<string, Promise<void>>>();
function withHostLock<T>(bb: BbPluginApi, hostId: string, fn: () => Promise<T>): Promise<T> {
  const byHost = hostLocks.get(bb) ?? hostLocks.set(bb, new Map()).get(bb)!;
  const prev = byHost.get(hostId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const marker = next.then(() => undefined, () => undefined);
  byHost.set(hostId, marker);
  return next.finally(() => { if (byHost.get(hostId) === marker) byHost.delete(hostId); });
}

type Outcome = "started" | "none" | "retry" | "candidate";
type UnassignedFlight = { taskId: string; stay: string | null; finished: boolean };

/**
 * One look at the project's queue: traverses global rank and dispatches either the first eligible existing-lead card
 * or the first eligible unassigned (`START_QUEUE`) head in a new lead session.
 * Anything that changed between the look and the claim is discarded and scanned again.
 * With `probeLimit` it looks as if that were the project's limit, claims nothing and answers `candidate` when a card would start only under it.
 */
async function selectAndStart(bb: BbPluginApi, store: TasksApiStore, projectId: string, skipped: Set<string>, flight?: UnassignedFlight, probeLimit?: number): Promise<Outcome> {
  const db = bb.storage.database();
  if (!autoDispatchEnabled(db, projectId)) return "none";
  const ranked = projectRows(db, projectId);
  if (!ranked.length) return "none";
  // Each lead's front card is its first by stored rank; the pass then takes the rows in dispatch order.
  const fronts = new Map<string, string>();
  for (const row of ranked) if (!fronts.has(row.thread_id)) fronts.set(row.thread_id, row.task_id);
  // Before the pass reads the stays.
  if (probeLimit === undefined) for (const taskId of fronts.values()) if (returnedParked(db, taskId)) renewStay(db, taskId, "returned to backlog");
  const revision = queueRevision(db, projectId);
  const rows = dispatchOrder(db, projectId, ranked, (row) => row.task_id);
  const before: Seen[] = rows.map((row) => ({ taskId: row.task_id, threadId: row.thread_id, stay: currentStay(db, row.task_id)?.stay ?? null }));
  const limit = probeLimit ?? getLimit(db, projectId).limit;
  const lookAhead = probeLimit === undefined ? {} : { atLimit: probeLimit };
  let host = await readWorkFacts(bb, store, projectId);
  // One count for every row's cap check; read again whenever the skips above are judged again.
  let cap: StartCap | undefined;
  const capped = (taskId: string) => limit !== null && (cap ??= startCap(db, projectId, computeOccupancy(db, projectId, host.facts, host.verified).holders)).capped(taskId);
  /** An urgent card this pass cannot start for its own reason gives up the urgent place: the round runs again with the card at its rank. */
  const givesUp = (taskId: string): boolean => {
    if (probeLimit !== undefined || !boosted(db, projectId, taskId)) return false;
    markUnready(db, projectId, taskId);
    const entry = running.get(bb)?.get(projectId);
    if (entry) { entry.dirty = true; entry.wake?.(); }
    return true;
  };

  const reachable = new Map<string, "yes" | "no" | "unknown">();
  const live = async (threadId: string): Promise<"yes" | "no" | "unknown"> => {
    const known = reachable.get(threadId);
    if (known !== undefined) return known;
    const ok = await leadReachability(bb, threadId);
    reachable.set(threadId, ok);
    return ok;
  };

  /** Captures synchronous evidence for skipping any row (existing-lead or unassigned), rechecked at the claim boundary. */
  const skipEvidence = (row: { task_id: string; thread_id: string }, behindHead: boolean) => {
    if (row.thread_id === START_QUEUE) {
      const stay = currentStay(db, row.task_id)?.stay ?? null;
      const last = stay !== null ? latestAutoUnassignedForStay(db, row.task_id, stay) : undefined;
      return JSON.stringify([
        "unassigned",
        behindHead,
        unassignedCandidateSkip(db, row.task_id),
        activeStart(db, row.task_id)?.state ?? null,
        openGateAttemptOf(db, row.task_id)?.state ?? null,
        openReservationOf(db, row.task_id)?.state ?? null,
        unsettledQueueDelivery(db, row.task_id)?.state ?? null,
        last ? [last.id, last.state, last.retryAfter] : null,
        managerOf(db, projectId),
        startArgsSetting(db, projectId),
      ]);
    }
    return JSON.stringify([
      autoCardBlock(db, row.task_id),
      [fronts.get(row.thread_id) === row.task_id, leadState(db, projectId, row.thread_id, row.task_id, host)],
    ]);
  };

  type Skipped = { taskId: string; threadId: string; behindHead: boolean; evidence: string; why: string; valid: () => boolean };
  const higher: Skipped[] = [];

  type LeadCandidate = { kind: "lead"; proof: Extract<Awaited<ReturnType<typeof inspectStartEligibility>>, { kind: "waiting" }> };
  type UnassignedCandidate = {
    kind: "unassigned";
    proof: Extract<Awaited<ReturnType<typeof inspectStartEligibility>>, { kind: "waiting" }>;
    manager: string;
    args: string[];
    bbProjectId: string;
    hostId: string;
    planning: ReturnType<typeof planningStep>;
  };
  // `unready`: the reason is the card's own, not the limit or another claim.
  type Verdict =
    | { kind: "skip"; why: string; valid: () => boolean; unready?: true }
    | { kind: "stop"; unready?: true }
    | LeadCandidate
    | UnassignedCandidate;
  const always = () => true;

  const judgeLead = async (row: { task_id: string; thread_id: string }): Promise<Verdict> => {
    const block = autoCardBlock(db, row.task_id);
    if (block) return { kind: "skip", why: `block:${block}`, valid: always };
    if (capped(row.task_id)) return { kind: "skip", why: "started-cap", valid: always };
    const proof = await inspectStartEligibility(bb, row.task_id);
    if (proof.kind === "unknown") return { kind: "stop", unready: true };
    if (proof.kind !== "waiting") return { kind: "skip", why: "proof", valid: proof.current, unready: true };
    if (!proof.current()) return { kind: "skip", why: "proof", valid: always, unready: true };
    if (fronts.get(row.thread_id) !== row.task_id) return { kind: "skip", why: "not-front", valid: always };
    const revision = lifecycleRevision(bb, row.thread_id);
    const reachability = await live(row.thread_id);
    if (reachability === "unknown") return { kind: "stop", unready: true };
    if (reachability === "no") return { kind: "skip", why: "lead-gone", valid: () => lifecycleRevision(bb, row.thread_id) === revision, unready: true };
    const state = leadState(db, projectId, row.thread_id, row.task_id, host);
    if (state === "unproven") return limit === null && !host.verified ? { kind: "skip", why: "lead-unproven", valid: always, unready: true } : { kind: "stop", unready: true };
    if (state !== "free") return { kind: "skip", why: "lead-busy", valid: always, unready: true };
    if (parkedLead(db, row.task_id) === row.thread_id) {
      const rest = await readLeadRest(bb, row.task_id, row.thread_id);
      const wait = rest.wait ?? cardWait(host.facts, row.task_id);
      if (wait) return { kind: "skip", why: wait, valid: rest.valid, unready: true };
    }
    return { kind: "lead", proof };
  };

  const judgeUnassigned = async (row: { task_id: string; thread_id: string }, behindHead: boolean): Promise<Verdict> => {
    const nowMs = Date.now();
    const skip = unassignedCandidateSkip(db, row.task_id, { nowMs });
    if (skip) return { kind: "skip", why: `unassigned-skip:${skip}`, valid: always };
    if (behindHead) return { kind: "skip", why: "unassigned-behind-head", valid: always };
    // Not an `unassigned-wait:`: a capped card is never the head.
    if (capped(row.task_id)) return { kind: "skip", why: "started-cap", valid: always };
    if (flight && !flight.finished && flight.taskId === row.task_id) return { kind: "skip", why: "unassigned-wait:in-flight", valid: () => !flight.finished };
    const stay = currentStay(db, row.task_id)?.stay ?? null;
    const hold = unassignedHeadHold(db, row.task_id, stay, nowMs);
    if (hold) {
      if (hold.kind === "retry_wait") {
        return { kind: "skip", why: `unassigned-wait:retry:${hold.retryAfter}`, valid: () => Date.now() < hold.retryAfterMs };
      }
      return { kind: "skip", why: `unassigned-wait:${hold.kind}`, valid: always };
    }
    const proof = await inspectStartEligibility(bb, row.task_id);
    if (proof.kind === "started") {
      return { kind: "skip", why: `unassigned-started:${proof.cause}`, valid: proof.current, unready: true };
    }
    if (proof.kind === "unknown" || !proof.current()) {
      return { kind: "skip", why: "unassigned-wait:eligibility-unknown", valid: always, unready: true };
    }
    if (limit !== null) {
      const admission = queueAdmission(db, row.task_id, host.facts, host.verified, lookAhead);
      if (admission.kind === "full" || admission.kind === "unproven") {
        return { kind: "skip", why: `unassigned-wait:project-limit:${admission.kind}`, valid: always };
      }
    }
    const bbProjectId = db.prepare<[string], { id: string | null }>("SELECT linked_bb_project_id AS id FROM projects WHERE id=?").get(projectId)?.id ?? null;
    const manager = await verifyAutoManager(bb, db, projectId, bbProjectId);
    if (!manager.ok) {
      const expectedManager = manager.manager;
      const rev = manager.revision;
      return {
        kind: "skip",
        why: `unassigned-wait:manager:${manager.reason}`,
        unready: true,
        valid: () => managerOf(db, projectId) === expectedManager && (!expectedManager || lifecycleRevision(bb, expectedManager) === rev),
      };
    }
    const planning = planningStep(db, row.task_id);
    const argsResult = prepareUnassignedBuilderArgs(db, projectId, db.prepare<[string], { key: string }>("SELECT p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(row.task_id)!.key, planning?.step);
    if (!argsResult.ok) return { kind: "skip", why: `unassigned-wait:args:${argsResult.reason}`, valid: always, unready: true };
    const placement = await resolveAutoPlacement(bb, db, projectId, { fresh: true, nowMs });
    if (placement.kind !== "ready") {
      return { kind: "skip", why: `unassigned-wait:${placement.kind}:${"reason" in placement ? placement.reason : "full"}`, valid: always, unready: true };
    }
    return { kind: "unassigned", proof, manager: manager.manager, args: argsResult.args, bbProjectId: placement.bbProjectId, hostId: placement.hostId, planning };
  };

  /** Re-reads every higher-ranked skip from the host with nothing cached; a change means we rescan. */
  const revalidateHigher = async (above: readonly Skipped[]): Promise<{ reason: string; stop: boolean } | null> => {
    reachable.clear();
    cap = undefined;
    for (const entry of above) {
      const verdict = entry.threadId === START_QUEUE
        ? await judgeUnassigned({ task_id: entry.taskId, thread_id: entry.threadId }, entry.behindHead)
        : await judgeLead({ task_id: entry.taskId, thread_id: entry.threadId });
      if (verdict.kind === "stop") return { reason: "a higher-ranked card could not be read again", stop: true };
      if (verdict.kind !== "skip" || verdict.why !== entry.why) return { reason: "a higher-ranked card changed", stop: false };
      entry.valid = verdict.valid;
    }
    return null;
  };

  let seenUnassignedHead = false, capRecorded = false;
  for (const [index, row] of rows.entries()) {
    if (queueRevision(db, projectId) !== revision) return "retry";
    const isUnassigned = row.thread_id === START_QUEUE;
    const behindHead = isUnassigned && seenUnassignedHead;
    // The earlier unassigned head is already recorded and revalidated before any claim. Rows behind it cannot start while it remains the head.
    if (behindHead) continue;
    if (skipped.has(row.task_id)) {
      if (isUnassigned && !behindHead && !unassignedCandidateSkip(db, row.task_id)) seenUnassignedHead = true;
      if (isUnassigned) higher.push({ taskId: row.task_id, threadId: row.thread_id, behindHead, evidence: skipEvidence(row, behindHead), why: "skipped-in-pass", valid: always });
      continue;
    }
    const verdict = isUnassigned ? await judgeUnassigned(row, behindHead) : await judgeLead(row);
    if ((verdict.kind === "stop" || verdict.kind === "skip") && verdict.unready && givesUp(row.task_id)) return "none";
    if (verdict.kind === "stop") return "none";
    if (verdict.kind === "skip") {
      // The first card the cap holds back is written down, once while the cap stays the same.
      if (verdict.why === "started-cap" && !capRecorded && probeLimit === undefined) {
        capRecorded = true;
        const hold = projectHold(db, row.task_id, host.facts, host.verified);
        if (hold?.cap) recordHeld(db, projectId, { taskId: row.task_id, key: cardFacts(db, row.task_id)!.key }, hold);
      }
      if (isUnassigned && !behindHead && verdict.why.startsWith("unassigned-wait:")) seenUnassignedHead = true;
      higher.push({ taskId: row.task_id, threadId: row.thread_id, behindHead, evidence: skipEvidence(row, behindHead), why: verdict.why, valid: verdict.valid });
      continue;
    }
    // The concurrent lane only sends existing leads. A newly eligible unassigned
    // head keeps its rank and is handled by the next ordinary scan.
    if (flight && verdict.kind === "unassigned") return "none";
    if (isUnassigned && !behindHead) seenUnassignedHead = true;
    if (probeLimit !== undefined) {
      if (verdict.kind === "lead" && higher.some((entry) => entry.why === "lead-unproven")) continue;
      // Judged after the cards coming back from a pause. A card the current limit already lets start is passed over.
      if (startsOnlyAt(db, row.task_id, host.facts, host.verified, probeLimit)) return "candidate";
      continue;
    }

    const stay = before[index]!.stay;
    const skippedAbove = [...higher];
    const checkAboveSync = (): string | null => {
      if (!autoDispatchEnabled(db, projectId)) return "automatic start was switched off";
      if (queueRevision(db, projectId) !== revision) return "the queue changed";
      for (const above of skippedAbove) {
        if (skipEvidence({ task_id: above.taskId, thread_id: above.threadId }, above.behindHead) !== above.evidence) return "a higher-ranked card changed";
        if (!above.valid()) return "a higher-ranked card's host read is obsolete";
      }
      return null;
    };

    if (verdict.kind === "lead") {
      if (skippedAbove.some((entry) => entry.why === "lead-unproven")) continue;
      const { proof } = verdict;
      const reservedForHigherFlight = (): boolean => {
        if (!flight || flight.finished || limit === null) return false;
        if (!skippedAbove.some((entry) => entry.taskId === flight.taskId && entry.why === "unassigned-wait:in-flight")) return false;
        const current = currentStay(db, flight.taskId);
        if (!current || current.threadId !== START_QUEUE || current.stay !== flight.stay || unassignedCandidateSkip(db, flight.taskId)) return false;
        const admission = queueAdmission(db, row.task_id, host.facts, host.verified);
        if (admission.kind !== "admitted") return false;
        const alreadyCounted = admission.occupancy.holders.some((holder) => holder.taskId === flight.taskId);
        return !alreadyCounted && admission.occupancy.count + 1 >= limit;
      };
      if (limit !== null) {
        const admission = queueAdmission(db, row.task_id, host.facts, host.verified);
        if (admission.kind === "started_cap") return "retry";
        if (admission.kind === "full" || admission.kind === "unproven" || reservedForHigherFlight()) return "none";
      }
      const recheck = (): string | null => {
        const aboveErr = checkAboveSync();
        if (aboveErr) return aboveErr;
        const blocked = autoCardBlock(db, row.task_id);
        if (blocked) return blocked;
        if (!proof.current()) return "the card's start eligibility changed";
        if (reservedForHigherFlight()) return "the higher unassigned start needs the project slot";
        if (leadState(db, projectId, row.thread_id, row.task_id, host) !== "free") return "the lead's availability changed";
        return null;
      };
      const auto: AutoStart = { recheck, revalidate: () => revalidateHigher(skippedAbove) };
      try {
        await startQueuedCard(bb, store, { taskId: row.task_id, actor: AUTO_ACTOR, expect: { threadId: row.thread_id, stay }, auto });
        return "started";
      } catch (error) {
        if (error instanceof AutoSelectionChanged) return error.stop ? "none" : "retry";
        if (error instanceof ProjectLimitRefusal || error instanceof OccupancyProofRefusal) return "none";
        bb.log.warn(`Automatic start of ${row.task_id} was not made: ${errorMessage(error)}`);
        skipped.add(row.task_id);
        return givesUp(row.task_id) ? "none" : "retry";
      }
    }

    // Unassigned head candidate: serialize per target host, refresh placement & capacity, revalidate higher rows, claim and call start.v2.
    const launch = async (): Promise<Outcome> => {
    try {
      return await withHostLock(bb, verdict.hostId, async (): Promise<Outcome> => {
        const nowMs = Date.now();
        const refreshed = await resolveAutoPlacement(bb, db, projectId, { fresh: true, nowMs });
        if (refreshed.kind !== "ready") return "retry";
        if (refreshed.hostId !== verdict.hostId) return "retry";
        const manager = await verifyAutoManager(bb, db, projectId, refreshed.bbProjectId);
        if (!manager.ok) return "retry";
        if (limit !== null || skippedAbove.some((entry) => entry.why === "lead-unproven")) host = await readWorkFacts(bb, store, projectId);
        const stale = await revalidateHigher(skippedAbove);
        if (stale) return stale.stop ? "none" : "retry";
        const freshArgs = prepareUnassignedBuilderArgs(db, projectId, db.prepare<[string], { key: string }>("SELECT p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(row.task_id)!.key, verdict.planning?.step);
        if (!freshArgs.ok) return "retry";

        const launchId = randomUUID();
        const claimed = store.transaction(() => {
          const aboveErr = checkAboveSync();
          if (aboveErr) throw new AutoSelectionChanged(aboveErr);
          const skip = unassignedCandidateSkip(db, row.task_id, { nowMs });
          if (skip) throw new AutoSelectionChanged(skip);
          if (hasCurrentLead(db, row.task_id)) throw new AutoSelectionChanged("the card already has a lead");
          if (JSON.stringify(planningStep(db, row.task_id)) !== JSON.stringify(verdict.planning)) throw new AutoSelectionChanged("the card's planning step changed");
          if (stay === null || currentStay(db, row.task_id)?.stay !== stay) throw new AutoSelectionChanged("the card's queue stay changed");
          if (unassignedHeadHold(db, row.task_id, stay, nowMs)) throw new AutoSelectionChanged("the card has an active launch or cooldown");
          if (!verdict.proof.current()) throw new AutoSelectionChanged("the card's start eligibility changed");
          if (managerOf(db, projectId) !== manager.manager) throw new AutoSelectionChanged("the project manager changed");
          if (unsettledQueueDelivery(db, row.task_id) || openGateAttemptOf(db, row.task_id) || openReservationOf(db, row.task_id) || activeStart(db, row.task_id)) {
            throw new AutoSelectionChanged("the card already has an unresolved launch");
          }
          if (limit !== null) {
            if (unreadClears(db, projectId)) throw new AutoSelectionChanged(UNREAD_CLEARS, true);
            const admission = queueAdmission(db, row.task_id, host.facts, host.verified);
            if (admission.kind === "started_cap") throw new AutoSelectionChanged("the project's started-card cap is reached");
            if (admission.kind === "full" && admission.returning.length) throw new AutoSelectionChanged("a paused card is coming back into the free slot", true);
            precheckGateStart(db, { taskId: row.task_id, facts: host.facts, verified: host.verified, queue: admission.queue });
          }
          return claimAutoUnassignedStart(db, {
            taskId: row.task_id, args: freshArgs.args, setter: AUTO_ACTOR, parentThreadId: manager.manager, launchId, stay, step: verdict.planning?.step ?? null,
          });
        });
        publishTasksChanged(bb, row.task_id, projectId);
        // Read before any refusal is recorded: the refusal itself takes the urgent place away.
        const urgentPlace = boosted(db, projectId, row.task_id, launchId);

        const retryAtIso = () => new Date(Date.now() + AUTO_UNASSIGNED_RETRY_MS).toISOString();
        try {
          const answer = await callStartV2(bb, {
            projectId: refreshed.bbProjectId,
            parentThreadId: manager.manager,
            args: freshArgs.args,
            dryRun: false,
            workBoardLaunchId: launchId,
            machine: refreshed.hostId,
          });
          if (answer.outcome === "success") {
            invalidateHostCapacity(refreshed.hostId);
            const current = getStartByLaunchId(db, launchId);
            if (current?.state === "launched") return "started";
            const att = getAttemptByLaunch(db, launchId);
            if (current?.state === "launching") {
              recordOutcome(db, current.id, "launching", {
                state: "unknown",
                error: att?.pendingReason ?? "Spawn Gate returned without completing lead attachment",
                threadId: answer.result.threadId ?? att?.threadId ?? null,
              }, { quiet: true });
            } else if (current?.state === "unknown" && answer.result.threadId && !current.threadId) {
              bindAutoChild(db, current.id, answer.result.threadId);
            }
            return "retry";
          }
          // Refusal from start.v2: check whether any unsettled reservation remains.
          const current = getStartByLaunchId(db, launchId);
          const att = getAttemptByLaunch(db, launchId);
          if (current?.state === "launching") {
            if (att && isUnresolved(att.state)) {
              recordOutcome(db, current.id, "launching", {
                state: "unknown", error: answer.message, reasonCode: answer.reasonCode, threadId: att.threadId, pendingRefusalRetryable: answer.retryable,
              }, { quiet: true });
            } else {
              recordOutcome(db, current.id, "launching", {
                state: "refused",
                error: answer.message,
                reasonCode: answer.reasonCode,
                retryAfter: answer.retryable ? retryAtIso() : null,
              }, { quiet: true });
            }
          }
          return "retry";
        } catch (error) {
          const message = errorMessage(error);
          const current = getStartByLaunchId(db, launchId);
          if (current?.state === "launched") { invalidateHostCapacity(refreshed.hostId); return "started"; }
          const att = getAttemptByLaunch(db, launchId);
          if (current?.state === "launching") {
            if (att && isUnresolved(att.state)) {
              recordOutcome(db, current.id, "launching", { state: "unknown", error: message, threadId: att.threadId }, { quiet: true });
            } else if (att?.state === "released" && att.outcomeCause === "no_start") {
              const definite = isDefiniteRefusal(error);
              const retryable = !definite || isRetryableRefusal(error);
              recordOutcome(db, current.id, "launching", {
                state: "refused", error: message, reasonCode: reasonCodeOf(message), retryAfter: retryable ? retryAtIso() : null,
              }, { quiet: true });
            } else if (isDefiniteRefusal(error)) {
              recordOutcome(db, current.id, "launching", {
                state: "refused", error: message, reasonCode: reasonCodeOf(message), retryAfter: isRetryableRefusal(error) ? retryAtIso() : null,
              }, { quiet: true });
            } else {
              recordOutcome(db, current.id, "launching", { state: "unknown", error: message }, { quiet: true });
            }
          }
          return "retry";
        } finally {
          // A refused urgent launch leaves the line at once: another round of this dispatch gives the slot it was keeping to the next return.
          const entry = running.get(bb)?.get(projectId);
          if (urgentPlace && entry && getStartByLaunchId(db, launchId)?.state === "refused") { entry.dirty = true; entry.wake?.(); }
          publishTasksChanged(bb, claimed.taskId, projectId);
        }
      });
    } catch (error) {
      if (error instanceof AutoSelectionChanged) return error.stop ? "none" : "retry";
      if (error instanceof ProjectLimitRefusal || error instanceof OccupancyProofRefusal) return "retry";
      bb.log.warn(`Automatic unassigned start of ${row.task_id} was not made: ${errorMessage(error)}`);
      skipped.add(row.task_id);
      return givesUp(row.task_id) ? "none" : "retry";
    }
    };
    const inFlight: UnassignedFlight = { taskId: row.task_id, stay, finished: false };
    const pending = launch().finally(() => { inFlight.finished = true; });
    const results = await Promise.allSettled([pending, leadLane(bb, store, projectId, inFlight, pending)]);
    const launchResult = results[0];
    if (launchResult.status === "rejected") throw launchResult.reason;
    if (results[1].status === "rejected") bb.log.warn(`Concurrent lead dispatch failed: ${errorMessage(results[1].reason)}`);
    return launchResult.value;
  }
  return "none";
}

/** Whether the dispatcher would start a card of the queue only if the project's limit were `atLimit`. A card it cannot judge counts as none. */
export async function autoStartCandidate(bb: BbPluginApi, store: TasksApiStore, projectId: string, atLimit: number): Promise<boolean> {
  return (await selectAndStart(bb, store, projectId, new Set(), undefined, atLimit)) === "candidate";
}

async function pass(bb: BbPluginApi, store: TasksApiStore, projectId: string, flight?: UnassignedFlight): Promise<void> {
  const skipped = new Set<string>();
  let started = 0, rescans = 0;
  while (started < MAX_STARTS_PER_PASS) {
    if (flight?.finished) return;
    const outcome = await selectAndStart(bb, store, projectId, skipped, flight);
    if (outcome === "started") { started++; rescans = 0; continue; }
    if (outcome === "retry" && ++rescans <= MAX_RESCANS) continue;
    return;
  }
}

/** Sends to existing leads while an unassigned launch is in flight: once at once, and again on every trigger until the launch settles. */
async function leadLane(bb: BbPluginApi, store: TasksApiStore, projectId: string, flight: UnassignedFlight, launch: Promise<unknown>): Promise<void> {
  const entry = running.get(bb)?.get(projectId);
  const settled = launch.then(() => undefined, () => undefined);
  while (!flight.finished) {
    // Listening starts before the pass, so a trigger that arrives during it is not lost.
    const woken = new Promise<void>((resolve) => { if (entry) entry.wake = resolve; });
    await pass(bb, store, projectId, flight);
    await Promise.race([settled, woken]);
  }
}

// One pass per project at a time; a trigger that arrives meanwhile is remembered and runs once more afterwards. The transactions, not this coalescer, enforce admission against other starts.
const MAX_REREADS = 3;
type Running = { dirty: boolean; promise: Promise<void>; wake?: () => void };
const running = new WeakMap<BbPluginApi, Map<string, Running>>();

export function dispatchProject(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<void> {
  // Each call gives an urgent card the first try at a freed slot again.
  clearUnready(bb.storage.database(), projectId);
  const byProject = running.get(bb) ?? running.set(bb, new Map()).get(bb)!;
  const existing = byProject.get(projectId);
  if (existing) { existing.dirty = true; existing.wake?.(); return existing.promise; }
  const entry: Running = { dirty: false, promise: Promise.resolve() };
  entry.promise = (async () => {
    let rereads = 0;
    do {
      entry.dirty = false;
      // Paused cards that are ready come back before the queue starts anything.
      try { if (hasReturns(bb.storage.database(), projectId)) await returnPass(bb, store, projectId); } catch (error) { bb.log.warn(`Return of paused cards of ${projectId} failed: ${errorMessage(error)}`); }
      try { await pass(bb, store, projectId); } catch (error) { bb.log.warn(`Automatic start of the queue of ${projectId} failed: ${errorMessage(error)}`); }
      // A claim was refused for a clear this round had not read: read it and choose again. Bounded, so a session that never settles waits for the next sweep.
      if (unreadClears(bb.storage.database(), projectId) && rereads++ < MAX_REREADS) entry.dirty = true;
    } while (entry.dirty);
  })().finally(() => { byProject.delete(projectId); });
  byProject.set(projectId, entry);
  return entry.promise;
}

/** As `wakeReturns` without the queue: for a send that failed, which the queue must not try again at once. */
export function wakeReturnPass(bb: BbPluginApi, store: TasksApiStore, projectId: string): void {
  if (hasReturns(bb.storage.database(), projectId)) void returnPass(bb, store, projectId).catch((error: unknown) => bb.log.warn(`Return of paused cards of ${projectId} failed: ${errorMessage(error)}`));
}

/** Called after something freed a slot or changed a pause: a paused card that waits to come back is looked at now rather than at the next minute. */
export function wakeReturns(bb: BbPluginApi, store: TasksApiStore, projectId: string): void {
  if (hasReturns(bb.storage.database(), projectId)) void dispatchProject(bb, store, projectId);
}

/** Runs the return-then-dispatch pass of every project that has a paused card waiting to come back. */
export async function sweepReturns(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  await Promise.all(returnProjects(bb.storage.database()).map((projectId) => dispatchProject(bb, store, projectId)));
}

/** Looks at every project whose dispatch mode is `auto`, and every one with a paused card waiting to come back: on startup, every minute and after each queue change. */
export async function sweepAutoDispatch(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const projects = db.prepare<[], { project_id: string }>("SELECT project_id FROM queue_dispatch_modes WHERE mode='auto' ORDER BY project_id").all();
  const ids = new Set([...projects.map(({ project_id }) => project_id), ...returnProjects(db)]);
  await Promise.all([...ids].map((projectId) => dispatchProject(bb, store, projectId)));
}
