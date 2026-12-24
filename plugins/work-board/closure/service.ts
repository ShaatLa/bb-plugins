import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import type { ClosedThread } from "../shared/contract";
import { deliveredTexts } from "../shared/delivered-texts";
import { errorMessage } from "../shared/errors";
import type { CloseNoticeHooks, CloseReservation } from "../plans/iteration-routing";
import { planningOn } from "../shared/project-settings";
import { statusLabel } from "../shared/statuses";
import { inWorkNow, isClosedStatus } from "../shared/workflow-policy";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { notifyThread } from "../steer";
import { environmentFingerprint, otherActivity, SAMPLE_TIMEOUT_MS, uncommittedState } from "./environment";
import { PENDING } from "./format";
import { isOracleRow, NOTICE_ATTEMPT_CAP, REASON, UNKNOWN_BASELINE, type ClosureAction, type ClosureThread, type NoticeState, type Recipient } from "./store";

const MAX_PARENT_HOPS = 5;
/** How far up a session's parents are followed to find the linked sessions it is below. */
const MAX_LINEAGE_HOPS = 20;
const MAX_MEMO = 256;
/** A closure older than this at the turn start is not compared: a thread that keeps working after many cards is not unfinished on each. */
export const CLOSED_CARD_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Why a row's link was held back until this decision; null at the close itself. */
type Held = "turn" | "woken" | null;

type TurnThread = { id: string; parentThreadId: string | null; environmentId: string | null };

/** The time the first attempt to tell the lead of a canceled card may take before its session is archived as usual. */
export const CLOSE_NOTICE_FIRST_ATTEMPT_MS = 5000;
/** How long a lead that was told waits for the turn the notice starts; after it the row is kept. */
export const CLOSE_NOTICE_TURN_MS = 10 * 60_000;
export const closeNoticeTimings = { firstAttemptMs: CLOSE_NOTICE_FIRST_ATTEMPT_MS, turnMs: CLOSE_NOTICE_TURN_MS };

/**
 * An eligible idle lead whose card the owner canceled is told before its session is archived. Its closure row is held back from the
 * normal paths while the notice is sent, then waits for the turn that notice starts; the turn is checked at its idle, and the row
 * then goes through the same archive decision as any other.
 */
interface Park {
  closureId: string; threadId: string; linkId: string | null;
  /** Lifecycle events of the thread since the park, taken before the notice was sent so none arriving ahead of the result is lost. */
  events: Array<"active" | "idle">;
  phase: "delivering" | "awaiting" | "verifying" | "ended";
  marker: string | null;
  baselineSeq: number;
  timer?: ReturnType<typeof setTimeout>;
}

const claimable = (state: NoticeState, attempts: number) => (state === "none" || state === "failed") && attempts < NOTICE_ATTEMPT_CAP;
/** A row is sampled only while one of its recipients can still get the notice. */
const owesNotice = (entry: ClosureThread, hasParent: boolean) =>
  claimable(entry.selfNotice, entry.selfAttempts) || (hasParent && claimable(entry.parentNotice, entry.parentAttempts));

/**
 * Everything that happens to the sessions of a closed card after the status write committed: the archive decision with
 * its re-checks, the turn-bound intents, and the notices to a session that works inside the closed card.
 */
export function createClosureService(bb: BbPluginApi, tasks: TasksStore, closeNotices?: CloseNoticeHooks) {
  const closures = tasks.closures;
  const parks = new Map<string, Park[]>();
  const parkOf = (closureId: string, threadId: string) => parks.get(threadId)?.find((park) => park.closureId === closureId && park.phase !== "ended");
  const unpark = (park: Park) => {
    park.phase = "ended";
    clearTimeout(park.timer);
    const rest = (parks.get(park.threadId) ?? []).filter((other) => other !== park);
    if (rest.length) parks.set(park.threadId, rest); else parks.delete(park.threadId);
  };
  const parkedIds = (threadId: string) => (parks.get(threadId) ?? []).filter((park) => park.phase !== "ended").map((park) => park.closureId);
  const evaluations = new Map<string, Promise<ClosedThread[]>>();
  // Archive decisions in flight, by closure and thread: the close evaluation joins one an idle started meanwhile.
  const decisions = new Map<string, Promise<void>>();
  // Live turn comparisons by thread, from the turn start until the final Git read at its idle. Any other thread's turn
  // start on the same environment latches one as ambiguous: Git cannot tell whose edits it sees. A restart drops them
  // together with the stored baselines.
  // `reading` marks a comparison whose idle took it and is doing the final read: that idle alone releases it.
  const comparisons = new Map<string, { environmentId: string; ambiguous: boolean; reading: boolean }>();
  // One attempt per turn: `turnStarted` bumps the thread's token before any await, and the first `turnEnded` of a token
  // records it, so a duplicate idle of the same turn returns at once. A restart empties both: the boot token is 0.
  // Tokens come from one counter and are never reused, and the two maps are evicted together, so an evicted thread can
  // never meet its old token again and have a real idle taken for a duplicate.
  const turns = new Map<string, { token: number; at: number }>();
  const endedToken = new Map<string, number>();
  let lastToken = 0;
  const boundTurns = () => {
    while (turns.size > MAX_MEMO * 4) { const id = turns.keys().next().value!; turns.delete(id); endedToken.delete(id); }
    while (endedToken.size > MAX_MEMO * 4) { const id = endedToken.keys().next().value!; endedToken.delete(id); turns.delete(id); }
  };
  // One batch at a time per thread and recipient.
  const deliveries = new Map<string, Promise<unknown>>();

  const publish = (taskId: string, ...channels: string[]) => {
    for (const channel of channels) bb.realtime.publish(channel, { taskId });
  };

  /** The card behind a closure when it is still closed (current closure, status closed under the project's policy). */
  function closedCard(closureId: string, taskId: string) {
    if (!closures.isCurrent(closureId)) return null;
    const task = tasks.getTask(taskId);
    const project = task && tasks.getProject(task.projectId);
    if (!task || !project || !isClosedStatus(project, task.status)) return null;
    return { task, project };
  }

  /** A role the thread keeps beyond this card; shared by closure rows and plan reviewers. */
  function standingWork(threadId: string, exceptTaskId: string): string | null {
    if (closures.managesProject(threadId)) return "project manager";
    const queued = closures.queuedCard(threadId, exceptTaskId);
    return queued ? `has queued card ${queued}` : null;
  }

  /** What the thread's other work says about archiving it at a card's close. */
  function otherWork(threadId: string, exceptTaskId: string): string | null {
    // A link with no role to a parked card is a mention of it, not work on it.
    const open = closures.otherLinks(threadId, exceptTaskId).find((link) => link.open && !(link.role === null && link.status === BACKLOG_STATUS));
    if (open) return `linked to ${open.key}`;
    if (closures.reviewsOpenFor(threadId, exceptTaskId)) return "reviewer of an open plan";
    return standingWork(threadId, exceptTaskId);
  }

  /** The disqualifiers that do not depend on the turn: known at the close, and again just before the archive. */
  function eligibility(entry: ClosureThread): string | null {
    // A card's own Oracle is archived whatever the project's archiving says, and even once the card is open again: its binding ended at the close.
    if (!isOracleRow(entry)) {
      const card = closedCard(entry.closureId, entry.taskId);
      if (!card) return "card reopened";
      if (card.project.archiveThreadsOnClose === "off") return REASON.off;
      if (!closures.linkUnchanged(entry)) return "link changed";
    }
    return otherWork(entry.threadId, entry.taskId);
  }

  /** The synchronous part of the decision of a claimed row; it runs before the SDK reads and again right before the call. */
  function guard(entry: ClosureThread): string | null {
    const current = closures.row(entry.closureId, entry.threadId);
    if (!current || current.action !== "evaluating") return "decided elsewhere";
    if (current.seenActive) return REASON.newTurn;
    return eligibility(current);
  }

  /** Archiving a thread removes its worktree, and uncommitted files with it. */
  async function worktreeReason(environmentId: string | null): Promise<string | null> {
    // Git is read only for a worktree: any other environment stays as it is.
    if (!environmentId || !(await bb.sdk.environments.get({ environmentId })).isWorktree) return null;
    const state = await uncommittedState(bb, environmentId, AbortSignal.timeout(SAMPLE_TIMEOUT_MS));
    if (state === "clean") return null;
    return state === "dirty" ? "uncommitted files in its worktree" : "its worktree could not be read";
  }

  /**
   * The reads every archive needs, for a closure row or a reviewer; any doubt keeps the thread. At the close of a
   * working session (`idle` false) the same disqualifiers apply except that it is, of course, not idle yet, and its
   * worktree is left to the check at its idle. Live child threads are read before the worktree: a child that shares it
   * may still commit, so its files are judged only once no child is left. They are read again after a clean worktree:
   * one created meanwhile would be archived with its parent.
   */
  async function threadReason(threadId: string, idle = true): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt != null || thread.deletedAt != null) return REASON.gone;
      if (thread.pinnedAt != null) return "pinned";
      if (idle && (thread.status !== "idle" || thread.runtime.displayStatus !== "idle")) return "not idle";
      if ((await bb.sdk.threads.queue.list({ threadId })).length > 0) return "has queued input";
      const hasChildren = async () => (await bb.sdk.threads.childSummary({ threadId })).unarchivedDescendantCount > 0;
      if (await hasChildren()) return REASON.children;
      if (!idle) return null;
      return (await worktreeReason(thread.environmentId)) ?? ((await hasChildren()) ? REASON.children : null);
    } catch (error) {
      bb.log.warn(`Could not check ${threadId} before archiving: ${errorMessage(error)}`);
      return "could not verify";
    }
  }

  /** Calls the archive; true only when the SDK reports the thread archived. */
  async function archive(threadId: string): Promise<boolean> {
    try {
      return (await bb.sdk.threads.archive({ threadId })).archivedThreadIds.includes(threadId);
    } catch (error) {
      bb.log.warn(`Could not archive ${threadId}: ${errorMessage(error)}`);
      return false;
    }
  }

  /** The parents of a thread, nearest first; a failed read ends the list. */
  async function ancestors(threadId: string): Promise<string[]> {
    const found: string[] = [];
    try {
      let id = (await bb.sdk.threads.get({ threadId })).parentThreadId;
      while (id && found.length < MAX_LINEAGE_HOPS) {
        found.push(id);
        id = (await bb.sdk.threads.get({ threadId: id })).parentThreadId;
      }
    } catch (error) {
      bb.log.warn(`Could not read the parents of ${threadId}: ${errorMessage(error)}`);
    }
    return found;
  }

  /** The closure's linked sessions that are below the thread. */
  async function linkedBelow(closureId: string, threadId: string): Promise<string[]> {
    const others = closures.rows(closureId).filter((entry) => entry.threadId !== threadId);
    const chains = await Promise.all(others.map((entry) => ancestors(entry.threadId)));
    return others.filter((_, index) => chains[index]!.includes(threadId)).map((entry) => entry.threadId);
  }

  const actionsOf = (closureId: string, threadIds: readonly string[]) => threadIds.map((id) => closures.row(closureId, id)?.action);
  const undecided = (action: ClosureAction | undefined) => action !== undefined && action !== "archived" && action !== "kept";

  /**
   * A row below was archived or kept: each parent waiting on its child sessions is decided again. A parent that is not
   * idle stays `on_idle` for its own idle.
   */
  async function wakeAbove(closureId: string, threadId: string): Promise<void> {
    const waiting = closures.rows(closureId).filter((entry) => entry.action === "on_idle" && entry.reason === REASON.waiting);
    if (!waiting.length) return;
    const above = await ancestors(threadId);
    for (const parent of waiting.filter((entry) => above.includes(entry.threadId))) {
      try {
        const thread = await bb.sdk.threads.get({ threadId: parent.threadId });
        if (thread.status !== "idle" || thread.runtime.displayStatus !== "idle") continue;
        if (closures.claim(closureId, parent.threadId, ["on_idle"], "evaluating")) await decide({ ...parent, action: "evaluating" }, "woken");
      } catch (error) {
        bb.log.warn(`Could not decide ${parent.threadId} after its child session: ${errorMessage(error)}`);
      }
    }
  }

  /** Keeps a row from one of the `from` actions and decides the parents that waited for it. */
  async function keepRow(closureId: string, threadId: string, from: readonly ClosureAction[], reason: string): Promise<boolean> {
    const kept = closures.claim(closureId, threadId, from, "kept", { reason });
    if (kept) await wakeAbove(closureId, threadId);
    return kept;
  }

  /**
   * Writes a closed card's line and releases its link once. A link that was detached or replaced meanwhile is left
   * alone and, for a plain release, gets no line; `always` writes the line even when the archive event removed the link first.
   */
  function release(entry: ClosureThread, text: string, always = false): void {
    const linked = closures.linkUnchanged(entry);
    if (!linked && !always) return;
    if (linked && entry.linkId) tasks.retireTaskThread(entry.linkId, "released");
    tasks.createComment({ taskId: entry.taskId, threadId: entry.threadId, kind: "system", authorName: "Work Board", body: text });
    publish(entry.taskId, "threads:changed", "comments:changed");
  }

  /**
   * Decides one claimed (`evaluating`) row. `held` says the link was held back from the 0.59.3 release, so it is
   * released here, whether the thread was archived or kept: `turn` at the first live idle of an `on_idle` row, `woken`
   * when a session below was decided.
   */
  function decide(entry: ClosureThread, held: Held): Promise<void> {
    const key = `${entry.closureId}/${entry.threadId}`;
    const running: Promise<void> = decideNow(entry, held).finally(() => { if (decisions.get(key) === running) decisions.delete(key); });
    decisions.set(key, running);
    return running;
  }

  async function decideNow(entry: ClosureThread, held: Held): Promise<void> {
    const key = tasks.getTask(entry.taskId)?.key ?? entry.taskId;
    const keep = async (reason: string, from: "evaluating" | "archiving") => {
      // The 0.59.3 release is only for the link this row was made for, on a card that is still closed.
      if (closures.claim(entry.closureId, entry.threadId, [from], "kept", { reason })) {
        // A card's own Oracle has no link to detach: the card still says why it stayed, even once it is open again.
        const oracle = isOracleRow(entry);
        if (held && (oracle || closedCard(entry.closureId, entry.taskId))) {
          const what = held === "turn" ? `finished its turn after ${key} was closed` : `stayed after ${key} was closed`;
          release(entry, `Thread ${oracle ? "kept" : "detached"} (automatic): @thread:${entry.threadId} ${what}; not archived: ${reason}`, oracle);
        }
        await wakeAbove(entry.closureId, entry.threadId);
      }
    };
    // Twice at most: a child session archived while the thread was being read leaves the child count stale.
    for (let attempt = 0; ; attempt++) {
      let reason = guard(entry);
      if (!reason) reason = await threadReason(entry.threadId);
      const below = reason === REASON.children ? await linkedBelow(entry.closureId, entry.threadId) : [];
      reason = guard(entry) ?? reason;
      if (!reason) break;
      if (reason !== REASON.children) return keep(reason, "evaluating");
      const actions = actionsOf(entry.closureId, below);
      if (actions.some(undecided)) {
        closures.claim(entry.closureId, entry.threadId, ["evaluating"], "on_idle", { reason: REASON.waiting });
        return;
      }
      if (attempt > 0 || !actions.includes("archived")) return keep(reason, "evaluating");
    }
    const attemptId = crypto.randomUUID();
    if (!closures.claim(entry.closureId, entry.threadId, ["evaluating"], "archiving", { attemptId })) return;
    if (!(await archive(entry.threadId))) return keep(REASON.failed, "archiving");
    // The archived event may have come first; the row is ours either way, and the line is written once.
    if (closures.claim(entry.closureId, entry.threadId, ["archiving"], "archived")) {
      release(entry, `Thread archived (automatic): @thread:${entry.threadId} — ${key} was closed`, true);
      bb.log.info(`Archived ${entry.threadId}: ${key} was closed (closure ${entry.closureId}, attempt ${attemptId})`);
      await wakeAbove(entry.closureId, entry.threadId);
    }
  }

  /** One candidate row at its close (or late link): an idle session is checked at once, a working one waits for its idle. */
  async function settle(closureId: string, threadId: string): Promise<void> {
    const entry = closures.row(closureId, threadId);
    if (!entry || entry.action !== "candidate" || parkOf(closureId, threadId)) return;
    const closer = closures.closedBy(closureId);
    // A card's own Oracle has no link to keep its status current, so it is read from the host.
    const liveStatus = isOracleRow(entry) ? await oracleStatus(threadId) : entry.liveStatus;
    if (closer === threadId || liveStatus === "working" || liveStatus === "starting") {
      // What is known now (other work, a pin) is said now, not after the agent was told to start fresh.
      // The local checks run again after the reads, which took time.
      let reason = eligibility(entry);
      if (!reason) reason = await threadReason(threadId, false);
      const below = reason === REASON.children ? await linkedBelow(closureId, threadId) : [];
      // A linked child archived meanwhile leaves the child count stale: what is left is read again.
      if (below.length) {
        const actions = actionsOf(closureId, below);
        if (!actions.some(undecided) && actions.includes("archived")) reason = await threadReason(threadId, false);
      }
      reason = eligibility(entry) ?? reason;
      const fresh = closures.row(closureId, threadId);
      if (!fresh || fresh.action !== "candidate") return;
      const waits = reason === REASON.children && actionsOf(closureId, below).some(undecided);
      if (reason && !waits) await keepRow(closureId, threadId, ["candidate"], reason);
      else if (fresh.seenActive) await keepRow(closureId, threadId, ["candidate"], REASON.newTurn);
      else closures.claim(closureId, threadId, ["candidate"], "on_idle", { reason: waits ? REASON.waiting : null });
    } else if (liveStatus === "idle") {
      if (closures.claim(closureId, threadId, ["candidate"], "evaluating")) await decide({ ...entry, action: "evaluating" }, null);
    } else await keepRow(closureId, threadId, ["candidate"], `thread ${liveStatus}`);
  }

  /** `idle` or `failed` as the host says it; anything else, a failed read included, waits for the idle, whose checks read the thread again. */
  async function oracleStatus(threadId: string): Promise<string> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.status === "error") return "failed";
      return thread.status === "idle" && thread.runtime.displayStatus === "idle" ? "idle" : "working";
    } catch (error) {
      bb.log.warn(`Could not read ${threadId} before archiving: ${errorMessage(error)}`);
      return "working";
    }
  }

  /** One comment naming each session the close did not archive, and why. */
  function reportLeft(rows: readonly ClosureThread[]): void {
    let left = rows.filter((entry) => entry.action !== "archived" && entry.reason !== REASON.gone && entry.reason !== REASON.off);
    const card = left[0] && closedCard(left[0].closureId, left[0].taskId);
    if (!card) return;
    // With the project's archiving off only a card's own Oracle was meant to be archived.
    if (card.project.archiveThreadsOnClose === "off") left = left.filter(isOracleRow);
    if (!left.length) return;
    const why = (entry: ClosureThread) =>
      entry.action === "kept" ? entry.reason : entry.action === "on_idle" ? entry.reason ?? "working: archived when its turn ends" : PENDING;
    tasks.createComment({ taskId: card.task.id, kind: "system", authorName: "Work Board", body: [`Not archived after ${card.task.key} was closed:`, ...left.map((entry) => `- @thread:${entry.threadId} — ${why(entry)}`)].join("\n") });
    publish(card.task.id, "comments:changed");
  }

  function summarize(rows: readonly ClosureThread[]): ClosedThread[] {
    return rows.map((entry): ClosedThread => {
      if (entry.action === "archived") return { threadId: entry.threadId, action: "archived", reason: null };
      if (entry.action === "kept") return { threadId: entry.threadId, action: "kept", reason: entry.reason };
      // A decision still running is not yet a promise: it is reported as pending and the agent is not told to start fresh.
      // A parent waiting on its child sessions is pending too: its own turn end alone does not archive it.
      return { threadId: entry.threadId, action: "on_idle", reason: entry.action === "on_idle" && entry.reason === null ? null : PENDING };
    });
  }

  /** The highest event sequence of a thread: the point after which its next turn is the one the notice starts. */
  async function newestSeq(threadId: string): Promise<number> {
    const [latest] = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1", signal: AbortSignal.timeout(closeNoticeTimings.firstAttemptMs) });
    return latest?.seq ?? 0;
  }

  /** Whether everything the thread was asked since `baselineSeq` is the one marked Work Board request, and it was accepted. */
  async function onlyNoticeTurn(park: Park): Promise<boolean> {
    if (!park.marker) return false;
    const events = await bb.sdk.threads.events.list({ threadId: park.threadId, types: ["client/turn/requested", "turn/input/accepted"], order: "asc", limit: "100", afterSeq: String(park.baselineSeq), signal: AbortSignal.timeout(closeNoticeTimings.firstAttemptMs) });
    if (events.length >= 100) return false;
    const requests = events.filter((event) => event.type === "client/turn/requested");
    const accepted = events.filter((event) => event.type === "turn/input/accepted");
    const ours = requests.filter((event) => deliveredTexts(event.data).some((text) => text.includes(park.marker!)));
    const ids = new Set(ours.map((event) => (event.data as { requestId?: string }).requestId).filter((id): id is string => typeof id === "string"));
    return ids.size === 1 && ours.length === requests.length && accepted.length > 0 && accepted.every((event) => ids.has((event.data as { clientRequestId?: string }).clientRequestId ?? ""));
  }

  /** The row keeps its place in the closure but is no longer parked: it is kept, with the reason. */
  function keepParked(park: Park, reason: string): void {
    unpark(park);
    void keepRow(park.closureId, park.threadId, ["candidate", "on_idle"], reason).catch((error) => bb.log.warn(`Could not keep ${park.threadId}: ${errorMessage(error)}`));
  }

  /** The lead's idle after the notice: when the turn was the notice's alone, the row goes through the ordinary archive decision. */
  async function finishPark(park: Park): Promise<void> {
    if (park.phase !== "awaiting") return;
    const first = park.events.indexOf("active");
    // An idle ahead of the turn is not the turn's; a turn still running is waited for.
    if (first < 0 || !park.events.slice(first).includes("idle")) return;
    if (park.events.slice(first).join() !== "active,idle") return keepParked(park, REASON.newTurn);
    // Taken once. Events that arrive while the history is read still count: they are compared again afterwards.
    park.phase = "verifying";
    clearTimeout(park.timer);
    let verified = false;
    try { verified = await onlyNoticeTurn(park); } catch (error) { bb.log.warn(`Could not read the turn of ${park.threadId} after the close notice: ${errorMessage(error)}`); }
    const entry = closures.row(park.closureId, park.threadId);
    const generation = park.events.slice(first).join() === "active,idle";
    unpark(park);
    if (verified && generation && entry && entry.action === "on_idle" && entry.linkId === park.linkId && !entry.seenActive && closures.isCurrent(park.closureId)) {
      if (closures.claim(park.closureId, park.threadId, ["on_idle"], "evaluating")) await decide({ ...entry, action: "evaluating" }, "turn");
      return;
    }
    await keepRow(park.closureId, park.threadId, ["on_idle"], REASON.newTurn);
  }

  /**
   * The row leaves its park without a notice having been written. A turn that started and ended meanwhile is kept like any new turn after the
   * close; with none the row goes the ordinary way and the notice is routed again with whoever is reachable then.
   */
  async function releaseUnwritten(park: Park): Promise<void> {
    const turn = park.events.includes("active");
    unpark(park);
    if (turn) { await keepRow(park.closureId, park.threadId, ["candidate"], REASON.newTurn); return; }
    await settle(park.closureId, park.threadId);
  }

  /** The first attempt to tell the lead, then the wait for its turn. Resolves when the first attempt is over, never later than its deadline. */
  async function runPark(park: Park, reservation: CloseReservation): Promise<void> {
    try {
      // The deadline started at the reservation: the read of the history shares it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        park.baselineSeq = await Promise.race([newestSeq(park.threadId), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer before the deadline")), reservation.remainingMs()); })]);
      } finally { clearTimeout(timer); }
    } catch (error) {
      bb.log.warn(`Could not read ${park.threadId} before the close notice: ${errorMessage(error)}`);
      reservation.cancel();
      return releaseUnwritten(park);
    }
    const result = await reservation.run().catch((error) => {
      bb.log.warn(`Could not tell the lead ${park.threadId} that its card was canceled: ${errorMessage(error)}`);
      return { outcome: "uncertain" as const, marker: undefined };
    });
    if (park.phase === "ended") return;
    if (result.outcome === "accepted" && closures.claim(park.closureId, park.threadId, ["candidate"], "on_idle")) {
      park.phase = "awaiting";
      park.marker = result.marker ?? null;
      park.timer = setTimeout(() => { if (park.phase === "awaiting") keepParked(park, "close notice not followed by a turn"); }, closeNoticeTimings.turnMs);
      park.timer.unref?.();
      // The turn may have started and ended while the result was on its way.
      await finishPark(park);
      return;
    }
    if (result.outcome === "uncertain" || result.outcome === "accepted") return keepParked(park, REASON.unknownOutcome);
    return releaseUnwritten(park);
  }

  /** Parks the lead's row of a canceled card when the lead is an eligible idle session that still owes a notice; synchronous until the first read. */
  function parkLead(closureId: string, rows: readonly ClosureThread[]): Promise<void> | null {
    if (!closeNotices) return null;
    const taskId = rows[0]?.taskId;
    const notice = taskId ? closeNotices.pending(taskId) : null;
    const entry = notice && rows.find((row) => row.threadId === notice.lead);
    if (!notice || !entry || entry.action !== "candidate" || entry.liveStatus !== "idle" || closures.closedBy(closureId) === entry.threadId || eligibility(entry) !== null || parkOf(closureId, entry.threadId)) return null;
    const park: Park = { closureId, threadId: entry.threadId, linkId: entry.linkId, events: [], phase: "delivering", marker: null, baselineSeq: 0 };
    parks.set(park.threadId, [...(parks.get(park.threadId) ?? []), park]);
    // Reserved before any read: no other path may write to the lead until the deadline that starts here.
    const reservation = closeNotices.reserve(notice, closeNoticeTimings.firstAttemptMs, { closureId, linkId: entry.linkId });
    return runPark(park, reservation).catch((error) => { bb.log.warn(`Close notice of ${park.threadId} failed: ${errorMessage(error)}`); reservation.cancel(); keepParked(park, REASON.unknownOutcome); });
  }

  /** A lifecycle event of a thread, recorded before anything awaits; the turn the notice starts is checked at its idle. */
  function noteLifecycle(threadId: string, event: "active" | "idle"): void {
    for (const park of parks.get(threadId) ?? []) if (park.phase !== "ended") park.events.push(event);
  }

  async function parkedIdle(threadId: string): Promise<void> {
    await Promise.all((parks.get(threadId) ?? []).map((park) => finishPark(park).catch((error) => bb.log.warn(`Could not finish the close notice of ${threadId}: ${errorMessage(error)}`))));
  }

  /** The evaluation of one closure, made once however many paths ask (the post-commit hook, the CLI, the RPC). */
  function onClosed(closureId: string): Promise<ClosedThread[]> {
    let evaluation = evaluations.get(closureId);
    if (!evaluation) {
      evaluation = (async () => {
        try {
          // Before any other row is settled: the lead's row must not be claimed while the notice is being sent.
          const entries = closures.rows(closureId);
          const parked = parkLead(closureId, entries);
          for (const entry of entries) await settle(closureId, entry.threadId);
          if (parked) await parked;
          // A decision an idle started meanwhile is part of this result.
          await Promise.all([...decisions].filter(([key]) => key.startsWith(`${closureId}/`)).map(([, running]) => running.catch(() => undefined)));
        } catch (error) {
          bb.log.warn(`Could not evaluate the threads of a closed card: ${errorMessage(error)}`);
        }
        const rows = closures.rows(closureId);
        try { reportLeft(rows); } catch (error) { bb.log.warn(`Could not note the kept threads of a closed card: ${errorMessage(error)}`); }
        return summarize(rows);
      })();
      evaluations.set(closureId, evaluation);
      if (evaluations.size > MAX_MEMO) evaluations.delete(evaluations.keys().next().value!);
    }
    return evaluation;
  }

  /** A link written after the close: its row is added by the writer, and settled here. */
  async function lateLink(closureId: string | null, threadId: string): Promise<void> {
    if (!closureId) return;
    await settle(closureId, threadId).catch((error) => bb.log.warn(`Could not settle a late link: ${errorMessage(error)}`));
    // The close's own report has already run: a card's Oracle kept now is named in a line of its own, also on a card opened again.
    const row = closures.row(closureId, threadId);
    if (row && isOracleRow(row) && row.action === "kept" && row.reason !== REASON.gone) {
      const key = tasks.getTask(row.taskId)?.key ?? row.taskId;
      try { release(row, `Not archived after ${key} was closed:\n- @thread:${threadId} — ${row.reason}`, true); } catch (error) { bb.log.warn(`Could not note a kept late Oracle: ${errorMessage(error)}`); }
    }
  }

  /** The first live idle of a thread: the closure rows bound to its turn are claimed now, synchronously. */
  function claimIdle(threadId: string): ClosureThread[] {
    return closures.claimIdle(threadId, parkedIds(threadId)).map((closureId) => closures.row(closureId, threadId)!);
  }

  /** A live `thread.active`; the rows waiting for a close notice's turn are left as they are. */
  function markActive(threadId: string): ClosureThread[] {
    return closures.markActive(threadId, parkedIds(threadId));
  }

  /** After `markActive`: the rows it kept no longer hold up the parents that waited for them. */
  async function wakeParents(kept: readonly ClosureThread[]): Promise<void> {
    for (const entry of kept) await wakeAbove(entry.closureId, entry.threadId).catch((error) => bb.log.warn(`Could not decide the parents of ${entry.threadId}: ${errorMessage(error)}`));
  }

  /** Decides the rows `claimIdle` returned. */
  async function settleIdle(claimed: ClosureThread[]): Promise<void> {
    await Promise.all(claimed.map((entry) => decide(entry, "turn").catch((error) => bb.log.warn(`Could not decide ${entry.threadId}: ${errorMessage(error)}`))));
  }

  /** Recheck the exact attachment and all synchronous policy before and after the SDK reads. */
  function reviewEligible(entry: ReturnType<typeof closures.reviewCandidates>[number]): boolean {
    const current = closures.reviewCandidate(entry.id);
    if (!current || current.taskId !== entry.taskId || current.threadId !== entry.threadId || current.role !== entry.role || current.updatedAt !== entry.updatedAt) return false;
    const task = tasks.getTask(entry.taskId);
    const project = task && tasks.getProject(task.projectId);
    if (!task || !project || task.archivedAt || !planningOn(project) || project.archiveReviewerOnApproval !== "on" || isClosedStatus(project, task.status)) return false;
    if (otherWork(entry.threadId, entry.taskId)) return false;
    if (entry.role === "plan-review") return closures.planApproved(entry.taskId);
    const idleAt = Date.parse(entry.updatedAt);
    return inWorkNow(project, task.status) && Number.isFinite(idleAt) && Date.now() - idleAt >= 30 * 60_000;
  }

  let reviewPass: Promise<void> | null = null;
  function archiveFinishedReviews(): Promise<void> {
    if (reviewPass) return reviewPass;
    reviewPass = (async () => {
      for (const entry of closures.reviewCandidates()) {
        try {
          if (!reviewEligible(entry) || await threadReason(entry.threadId) || !reviewEligible(entry)) continue;
          if (await archive(entry.threadId)) bb.log.info(`Archived finished ${entry.role} session ${entry.threadId}`);
        } catch (error) {
          bb.log.warn(`Could not check review session ${entry.threadId}: ${errorMessage(error)}`);
        }
      }
    })().finally(() => { reviewPass = null; });
    return reviewPass;
  }

  /** The nearest ancestor that is not archived or deleted; null when there is none or a read fails. */
  async function liveParent(parentThreadId: string | null): Promise<string | null> {
    let id = parentThreadId;
    for (let hop = 0; id && hop < MAX_PARENT_HOPS; hop++) {
      const parent = await bb.sdk.threads.get({ threadId: id });
      if (parent.archivedAt == null && parent.deletedAt == null) return parent.id;
      id = parent.parentThreadId;
    }
    return null;
  }

  /**
   * A turn start (`thread.active`), called right after `markActive` and before any await. It latches every other live
   * comparison on the thread's environment, then stores this turn's baseline on the kept rows that may still notify.
   * Anything unreadable, or another thread already running on the environment, stores the unknown baseline.
   */
  async function turnStarted(thread: TurnThread, kept: ClosureThread[]): Promise<void> {
    turns.delete(thread.id);
    turns.set(thread.id, { token: ++lastToken, at: Date.now() });
    boundTurns();
    const environmentId = thread.environmentId;
    if (environmentId) for (const [id, comparison] of comparisons) if (id !== thread.id && comparison.environmentId === environmentId) comparison.ambiguous = true;
    const rows = kept.filter((entry) => !entry.workSeen && owesNotice(entry, thread.parentThreadId !== null));
    if (!rows.length) return;
    const store = (baseline: string, at: number) => rows.map((entry) => closures.setBaseline(entry, baseline, new Date(at).toISOString())).some(Boolean);
    if (!environmentId) {
      bb.log.info(`No closed-card comparison for ${thread.id}: the thread has no environment`);
      store(UNKNOWN_BASELINE, Date.now());
      return;
    }
    const comparison = { environmentId, ambiguous: false, reading: false };
    comparisons.set(thread.id, comparison);
    const at = Date.now();
    const signal = AbortSignal.timeout(SAMPLE_TIMEOUT_MS);
    const [fingerprint, busy] = await Promise.all([environmentFingerprint(bb, environmentId, signal), otherActivity(bb, environmentId, thread.id, null, signal)]);
    // A stored baseline hands the latch to the idle that takes it; otherwise (unreadable, or retired by an early idle
    // or a terminal event) nobody compares, and the latch goes now.
    if (fingerprint && !busy && store(JSON.stringify({ environmentId, fingerprint }), at)) return;
    if (!fingerprint || busy) {
      bb.log.info(`No closed-card comparison for ${thread.id}: ${fingerprint ? "another thread is running on its environment" : "its Git state could not be read"}`);
      store(UNKNOWN_BASELINE, at);
    }
    if (comparisons.get(thread.id) === comparison) comparisons.delete(thread.id);
  }

  /**
   * A turn end (`thread.idle`). The comparisons are taken synchronously at the call; Git is read again, and a change
   * no other thread can explain is recorded as work. Owed notices are then delivered, so a failed recipient is retried
   * at the end of a later turn, even one that only answered.
   */
  async function turnEnded(thread: TurnThread): Promise<void> {
    // Before the first await: a duplicate idle of the same turn finds the token recorded and does nothing.
    const turn = turns.get(thread.id);
    const token = turn?.token ?? 0;
    if (endedToken.get(thread.id) === token) return;
    endedToken.set(thread.id, token);
    boundTurns();
    const startedAt = turn?.at ?? Date.now();
    const comparison = comparisons.get(thread.id);
    const taken = closures.takeTurn(thread.id).filter((entry) => entry.turnBaseline !== UNKNOWN_BASELINE);
    const skip = (why: string) => bb.log.info(`No closed-card notice for ${thread.id}: ${why}`);
    // Rule 1: another open card explains the turn. Rule 2: only closures from the last 24 h.
    let working: string | null | undefined;
    const busy = () => {
      if (working !== undefined) return working;
      const open = closures.openCards(thread.id);
      return (working = open.length ? `it is working on ${open[0]}${open.length > 1 ? ` (and ${open.length - 1} more open card${open.length > 2 ? "s" : ""})` : ""}` : null);
    };
    const recent = (entry: ClosureThread) => startedAt - Date.parse(entry.closedAt) < CLOSED_CARD_WINDOW_MS;
    const keyOf = (entry: ClosureThread) => tasks.getTask(entry.taskId)?.key ?? entry.taskId;
    const old = (entries: ClosureThread[]) => skip(`closed more than 24 h ago (${entries.map(keyOf).join(", ")})`);
    const why = taken.length ? busy() : null;
    const comparable = why ? [] : taken.filter(recent);
    if (why) skip(why);
    else if (taken.length && comparable.length < taken.length) old(taken.filter((entry) => !recent(entry)));
    if (comparable.length) {
      if (comparison) comparison.reading = true;
      try {
        await compare(thread, comparable, comparison);
      } finally {
        if (comparison && comparisons.get(thread.id) === comparison) comparisons.delete(thread.id);
      }
    } else if (comparison && !comparison.reading) {
      // Nothing to compare (a reopened card, an early idle, a skipped turn): the turn's latch is orphaned. A latch whose
      // final read is in flight belongs to the idle before this duplicate one and stays.
      comparisons.delete(thread.id);
    }
    // Owed notices from earlier turns follow the same two rules: the ones they rule out are retired, not sent.
    const hasParent = thread.parentThreadId !== null;
    const owed = closures.owedNotices(thread.id).filter((entry) => owesNotice(entry, hasParent));
    const reason = owed.length ? busy() : null;
    const stale = reason ? owed : owed.filter((entry) => !recent(entry));
    if (stale.length) {
      const retired = closures.retireWork(stale);
      if (retired.length) bb.log.info(`Closed-card notice for ${thread.id} retired: ${reason ?? "closed more than 24 h ago"} (${retired.map(keyOf).join(", ")})`);
    }
    await notify(thread, owed.filter((entry) => !stale.includes(entry)));
  }

  /** A failed, deleted or archived thread: its turn is not compared, and reads still in flight cannot record or store. */
  function turnAbandoned(threadId: string): void {
    for (const park of [...(parks.get(threadId) ?? [])]) keepParked(park, "thread ended before the close notice turn");
    closures.abandonTurn(threadId);
    comparisons.delete(threadId);
  }

  /** A failed thread gets no idle: its waiting rows are kept, so a parent above does not wait for it. */
  async function turnFailed(threadId: string): Promise<void> {
    turnAbandoned(threadId);
    for (const closureId of closures.waitingOnIdle(threadId)) await keepRow(closureId, threadId, ["on_idle"], "thread failed");
  }

  async function compare(thread: TurnThread, rows: ClosureThread[], comparison: { ambiguous: boolean } | undefined): Promise<void> {
    // One turn start wrote every row's baseline, so the first one stands for all.
    const base = JSON.parse(rows[0]!.turnBaseline!) as { environmentId: string; fingerprint: string };
    const skip = (why: string) => bb.log.info(`No closed-card notice for ${thread.id}: ${why}`);
    if (thread.environmentId !== base.environmentId) return skip("its environment changed during the turn");
    const signal = AbortSignal.timeout(SAMPLE_TIMEOUT_MS);
    const [fingerprint, busy] = await Promise.all([
      environmentFingerprint(bb, base.environmentId, signal),
      otherActivity(bb, base.environmentId, thread.id, Date.parse(rows[0]!.turnBaselineAt!), signal),
    ]);
    if (!fingerprint) return skip("its Git state could not be read");
    if (busy || !comparison || comparison.ambiguous) return skip("another thread was active on its environment");
    if (fingerprint !== base.fingerprint) closures.recordWork(rows);
  }

  /** Runs one batch at a time per key; a later job waits and then finds the rows already claimed. */
  function serially<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (deliveries.get(key) ?? Promise.resolve()).then(job);
    const tail = run.then(() => undefined, () => undefined);
    deliveries.set(key, tail);
    void tail.then(() => { if (deliveries.get(key) === tail) deliveries.delete(key); });
    return run;
  }

  /**
   * One message to one recipient for all the rows of a turn. Each row keeps its own claim, so a retry and the rule that
   * an unknown outcome is never resent stay per row; only the claimed rows join the batch.
   */
  function deliver(thread: { id: string; parentThreadId: string | null }, who: Recipient, rows: ClosureThread[]): Promise<void> {
    return serially(`${thread.id}/${who}`, async () => {
      const claimed = rows.flatMap((entry) => (closedCard(entry.closureId, entry.taskId) ? [{ entry, attempt: closures.claimNotice(entry.closureId, thread.id, who) }] : []))
        .flatMap(({ entry, attempt }) => (attempt === null ? [] : [{ entry, attempt }]));
      if (!claimed.length) return;
      // Filled by `wanted` inside the serialized delivery and read by `text` right after it: what was checked is what is sent.
      let cards: Array<{ entry: ClosureThread; key: string; status: string }> = [];
      let transported = false;
      try {
        const to = who === "self" ? thread.id : await liveParent(thread.parentThreadId);
        if (!to) throw new Error("no recipient");
        const wanted = () => {
          cards = claimed.flatMap(({ entry }) => {
            const card = closedCard(entry.closureId, entry.taskId);
            return card ? [{ entry, key: card.task.key, status: statusLabel(card.task.status, card.project.statuses) }] : [];
          });
          return cards.length > 0;
        };
        // Git compares the whole environment, so the text says what changed, not who changed it.
        const where = who === "self" ? "in this session's environment" : `in the environment of @thread:${thread.id}`;
        const text = () => {
          if (cards.length === 1) {
            const { key, status } = cards[0]!;
            return `${key} is ${status}. Files ${where} changed during a turn after ${key} closed. If this is work for another card, it is fine; if ${key} is not finished, reopen it.`;
          }
          return `${cards.map(({ key, status }) => `${key} (${status})`).join(", ")}: files ${where} changed during a turn after these cards closed. If this is work for another card, it is fine; reopen any that is not finished.`;
        };
        const delivered = await notifyThread(bb, to, text, wanted);
        transported = delivered;
        const sent = delivered ? cards.map((card) => card.entry) : [];
        closures.finishNotices(sent, who, "sent");
        closures.finishNotices(claimed.map(({ entry }) => entry).filter((entry) => !sent.includes(entry)), who, "failed");
      } catch (error) {
        // After the transport call the notice may have arrived: its rows stay `sending`, an unknown outcome never resent.
        if (transported) {
          bb.log.warn(`Closed-card notice to the ${who} of ${thread.id} was sent, but its state could not be recorded; it stays unknown: ${errorMessage(error)}`);
          return;
        }
        closures.finishNotices(claimed.map(({ entry }) => entry), who, "failed");
        bb.log.warn(`Closed-card notice to the ${who} of ${thread.id} failed (attempt ${Math.max(...claimed.map(({ attempt }) => attempt))}): ${errorMessage(error)}`);
      }
    });
  }

  /**
   * The notice owed by a turn that changed files after the card closed: the thread hears about it once, and its
   * parent gets one informational copy, each as a single message however many cards closed.
   */
  async function notify(thread: { id: string; parentThreadId: string | null }, rows: ClosureThread[]): Promise<void> {
    if (!rows.length) return;
    await deliver(thread, "self", rows);
    if (thread.parentThreadId) await deliver(thread, "parent", rows);
  }

  return { onClosed, lateLink, claimIdle, markActive, wakeParents, noteLifecycle, parkedIdle, settleIdle, archiveFinishedReviews, turnStarted, turnEnded, turnAbandoned, turnFailed, liveComparisons: () => comparisons.size };
}

export type ClosureService = ReturnType<typeof createClosureService>;
