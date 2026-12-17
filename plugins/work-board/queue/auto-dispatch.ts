import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { OccupancyProofRefusal, ProjectLimitRefusal, cardWorkLinkSql, inspectAdmission } from "../active-limit/admission";
import { computeOccupancy, readWorkFacts, type WorkFacts } from "../active-limit/occupancy";
import { getLimit } from "../active-limit/store";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { errorMessage } from "../shared/errors";
import { SessionEnvironmentGoneError, assertSessionDeliverable } from "../steer";
import { autoDispatchEnabled } from "./auto-settings";
import { AutoSelectionChanged, startQueuedCard, type AutoStart } from "./executor-start";
import { inspectStartEligibility } from "./start-eligibility";
import { autoCardBlock } from "./auto-eligibility";
import { leadDeliveryHeld } from "./queue-starts";
import { currentStay, projectRows, START_QUEUE } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Host = { facts: WorkFacts; verified: boolean };

/** The actor an automatic start is recorded under. */
export const AUTO_ACTOR = "Work Board";
const MAX_STARTS_PER_PASS = 8;
const MAX_RESCANS = 4;

/** One queue row as the pass saw it, with the stay it was in: the signature a claim compares again inside its transaction. */
type Seen = { taskId: string; threadId: string; stay: string | null };
const seenRows = (db: Database, projectId: string): Seen[] => projectRows(db, projectId).map((row) => ({ taskId: row.task_id, threadId: row.thread_id, stay: currentStay(db, row.task_id)?.stay ?? null }));
const sameSeen = (now: readonly Seen[], before: readonly Seen[]) => before.every((row, index) => now[index]?.taskId === row.taskId && now[index]?.threadId === row.threadId && now[index]?.stay === row.stay);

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

type Outcome = "started" | "none" | "retry";

/**
 * One look at the project's queue: the first eligible row in rank order is claimed and sent to its lead. Anything that changed between the look and the claim is discarded and scanned again.
 * Only a card queued for an existing lead is sent automatically; a card with no lead keeps its rank and is skipped here (it starts by hand, as before).
 */
async function selectAndStart(bb: BbPluginApi, store: TasksApiStore, projectId: string, skipped: Set<string>): Promise<Outcome> {
  const db = bb.storage.database();
  if (!autoDispatchEnabled(db, projectId)) return "none";
  const rows = projectRows(db, projectId);
  if (!rows.length) return "none";
  const { limit } = getLimit(db, projectId);
  const host = await readWorkFacts(bb, store, projectId);
  // Without a verified view of the host no slot or lead is proven free: nothing starts (a limit that is on says the same through its admission below).
  if (!host.verified && limit === null) return "none";
  // A session that is definitely gone, archived, stopping or not deliverable is "no"; a read that merely failed is "unknown", which stops the pass rather than skipping the card.
  const reachable = new Map<string, "yes" | "no" | "unknown">();
  const live = async (threadId: string): Promise<"yes" | "no" | "unknown"> => {
    const known = reachable.get(threadId);
    if (known !== undefined) return known;
    let ok: "yes" | "no" | "unknown" = "unknown";
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") ok = "no";
      else {
        try { await assertSessionDeliverable(bb, thread.id, thread); ok = "yes"; } catch (error) { ok = error instanceof SessionEnvironmentGoneError ? "no" : "unknown"; }
      }
    } catch (error) { ok = typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "no" : "unknown"; }
    reachable.set(threadId, ok);
    return ok;
  };
  /** What the sync evidence for skipping a row was: its card block and whether it is its lane's first card and the lead's state. Read again at the claim boundary. */
  const skipEvidence = (row: { task_id: string; thread_id: string }) => JSON.stringify([
    autoCardBlock(db, store.tasks, row.task_id),
    [projectRows(db, projectId).find((other) => other.thread_id === row.thread_id)?.task_id === row.task_id, leadState(db, projectId, row.thread_id, row.task_id, host)],
  ]);
  /** A skipped higher-ranked card: the evidence it was skipped on, why, and `valid`: whether the host-backed read behind that reason still stands (checked synchronously inside the claim). */
  type Skipped = { taskId: string; threadId: string; evidence: string; why: string; valid: () => boolean };
  const higher: Skipped[] = [];

  type Verdict = { kind: "skip"; why: string; valid: () => boolean } | { kind: "stop" } | { kind: "candidate"; proof: Extract<Awaited<ReturnType<typeof inspectStartEligibility>>, { kind: "waiting" }> };
  const always = () => true;
  /** The whole judgment of one row from the host-backed reads it rests on: why it is skipped (a definite block of that candidate), that the pass must stop (something could not be read), or that it is a candidate. */
  const judge = async (row: { task_id: string; thread_id: string }): Promise<Verdict> => {
    const block = autoCardBlock(db, store.tasks, row.task_id);
    if (block) return { kind: "skip", why: `block:${block}`, valid: always };
    const proof = await inspectStartEligibility(bb, row.task_id);
    // Eligibility that could not be read stops the pass: a card behind it never takes the slot out of order. A card the host shows as started is simply not a candidate.
    if (proof.kind === "unknown") return { kind: "stop" };
    if (proof.kind !== "waiting") return { kind: "skip", why: "proof", valid: proof.current };
    if (!proof.current()) return { kind: "skip", why: "proof", valid: always };
    // A lead is sent only its first card, and only while its session is live; a busy lead keeps this card in place and the next row is tried, but a lead whose state could not be proven stops the pass.
    if (projectRows(db, projectId).find((other) => other.thread_id === row.thread_id)?.task_id !== row.task_id) return { kind: "skip", why: "not-front", valid: always };
    // The lifecycle generation is read before the host is asked, so an archive, restore or delete that arrives during the read makes this answer obsolete.
    const revision = lifecycleRevision(bb, row.thread_id);
    const reachability = await live(row.thread_id);
    if (reachability === "unknown") return { kind: "stop" };
    if (reachability === "no") return { kind: "skip", why: "lead-gone", valid: () => lifecycleRevision(bb, row.thread_id) === revision };
    const state = leadState(db, projectId, row.thread_id, row.task_id, host);
    if (state === "unproven") return { kind: "stop" };
    if (state !== "free") return { kind: "skip", why: "lead-busy", valid: always };
    return { kind: "candidate", proof };
  };
  /** Reads every higher-ranked skip again from the host with nothing cached: a skip whose reason is gone (a lead that came back) means that card is the one to start. */
  const revalidateHigher = async (above: readonly Skipped[]): Promise<{ reason: string; stop: boolean } | null> => {
    reachable.clear();
    for (const entry of above) {
      const verdict = await judge({ task_id: entry.taskId, thread_id: entry.threadId });
      if (verdict.kind === "stop") return { reason: "a higher-ranked card could not be read again", stop: true };
      if (verdict.kind !== "skip" || verdict.why !== entry.why) return { reason: "a higher-ranked card changed", stop: false };
      // The claim carries the validity of this latest read (its link signature, or the lead's lifecycle generation read before it), not the first pass's.
      entry.valid = verdict.valid;
    }
    return null;
  };

  const before = seenRows(db, projectId);
  for (const [index, row] of rows.entries()) {
    if (skipped.has(row.task_id)) continue;
    // A rank or stay seen at the start of the pass that no longer holds means the queue moved under the reads: scan again.
    if (!sameSeen(seenRows(db, projectId).slice(0, index + 1), before.slice(0, index + 1))) return "retry";
    // A card with no lead is not sent anywhere automatically; it keeps its rank for a manual Start.
    if (row.thread_id === START_QUEUE) continue;
    const evidence = skipEvidence(row);
    const verdict = await judge(row);
    if (verdict.kind === "stop") return "none";
    if (verdict.kind === "skip") { higher.push({ taskId: row.task_id, threadId: row.thread_id, evidence, why: verdict.why, valid: verdict.valid }); continue; }
    const { proof } = verdict;
    // The project's cap: with a limit on, a full or unproven count stops the whole pass (nothing after this card could take a new slot either).
    if (limit !== null) {
      const admission = inspectAdmission(db, row.task_id, host.facts, host.verified);
      if (admission.kind === "full" || admission.kind === "unproven") return "none";
    }
    const signature = before.slice(0, index + 1);
    const stay = signature[index]!.stay;
    const skippedAbove = [...higher];
    const recheck = (): string | null => {
      if (!autoDispatchEnabled(db, projectId)) return "automatic start was switched off";
      if (!sameSeen(seenRows(db, projectId).slice(0, index + 1), signature)) return "the queue changed";
      // The evidence for skipping every higher-ranked card is read again here, even with the queue rows unchanged: a pause cleared or a question answered meanwhile makes that card the one to start.
      // So is the host-backed read behind each skip (its link signature or the lead's lifecycle generation).
      for (const above of skippedAbove) {
        if (skipEvidence({ task_id: above.taskId, thread_id: above.threadId }) !== above.evidence) return "a higher-ranked card changed";
        if (!above.valid()) return "a higher-ranked card's host read is obsolete";
      }
      const blocked = autoCardBlock(db, store.tasks, row.task_id);
      if (blocked) return blocked;
      // The selected card's own start-eligibility evidence must still hold at the claim.
      if (!proof.current()) return "the card's start eligibility changed";
      if (leadState(db, projectId, row.thread_id, row.task_id, host) !== "free") return "the lead's availability changed";
      return null;
    };
    // Every host-backed reason a higher-ranked card was skipped is read again by the send itself, after all the awaits it makes to prepare the claim and with only the claim after it.
    const auto: AutoStart = { recheck, revalidate: () => revalidateHigher(skippedAbove) };
    try {
      await startQueuedCard(bb, store, { taskId: row.task_id, actor: AUTO_ACTOR, expect: { threadId: row.thread_id, stay }, auto });
      return "started";
    } catch (error) {
      if (error instanceof AutoSelectionChanged) return error.stop ? "none" : "retry";
      // The count itself refused it: nothing after it can start either.
      if (error instanceof ProjectLimitRefusal || error instanceof OccupancyProofRefusal) return "none";
      bb.log.warn(`Automatic start of ${row.task_id} was not made: ${errorMessage(error)}`);
      skipped.add(row.task_id);
      return "retry";
    }
  }
  return "none";
}

async function pass(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<void> {
  const skipped = new Set<string>();
  let started = 0, rescans = 0;
  while (started < MAX_STARTS_PER_PASS) {
    const outcome = await selectAndStart(bb, store, projectId, skipped);
    if (outcome === "started") { started++; rescans = 0; continue; }
    if (outcome === "retry" && ++rescans <= MAX_RESCANS) continue;
    return;
  }
}

// One pass per project at a time; a trigger that arrives meanwhile is remembered and runs once more afterwards. The transactions, not this coalescer, enforce admission against other starts.
type Running = { dirty: boolean; promise: Promise<void> };
const running = new WeakMap<BbPluginApi, Map<string, Running>>();

export function dispatchProject(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<void> {
  const byProject = running.get(bb) ?? running.set(bb, new Map()).get(bb)!;
  const existing = byProject.get(projectId);
  if (existing) { existing.dirty = true; return existing.promise; }
  const entry: Running = { dirty: false, promise: Promise.resolve() };
  entry.promise = (async () => {
    do {
      entry.dirty = false;
      try { await pass(bb, store, projectId); } catch (error) { bb.log.warn(`Automatic start of the queue of ${projectId} failed: ${errorMessage(error)}`); }
    } while (entry.dirty);
  })().finally(() => { byProject.delete(projectId); });
  byProject.set(projectId, entry);
  return entry.promise;
}

/** Looks at every project that has the switch on: on startup, every minute and after each queue change, so a release missed while the plugin was down does not strand a ready card. */
export async function sweepAutoDispatch(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const projects = db.prepare<[], { project_id: string }>("SELECT project_id FROM queue_auto_dispatch WHERE enabled=1 ORDER BY project_id").all();
  await Promise.all(projects.map(({ project_id }) => dispatchProject(bb, store, project_id)));
}
