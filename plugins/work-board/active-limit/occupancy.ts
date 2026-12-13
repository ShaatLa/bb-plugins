import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { activityService, type OccupancySample } from "../activity";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { workerAttachmentSql } from "../activity/qualification";
import { RECAP_WAITING, UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { errorMessage } from "../shared/errors";
import { closeIncompleteAttempts } from "./gate-store";
import { getLimit } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type LinkRow = { id: string; task_id: string; thread_id: string; role: string | null; historical_lead: number; link_origin: string | null; preset_name: string; live_status: string; updated_at: string };
const currentLink = (db: Database, id: string) => db.prepare<[string], LinkRow>("SELECT id, task_id, thread_id, role, historical_lead, link_origin, preset_name, live_status, updated_at FROM task_threads WHERE id=?").get(id);

// Negative evidence is process-local, bounded, and invalidated by a later event or any link change.
// Expiry never proves a session stopped: it only causes the conservative local fallback to return.
const NEGATIVE_TTL_MS = 60_000;
const MAX_NEGATIVE_LINKS = 4096;
type NegativeEvidence = { row: LinkRow; revision: number; host: BbPluginApi; at: number };
const negatives = new WeakMap<object, Map<string, NegativeEvidence>>();
const negativeMap = (db: Database) => {
  let entries = negatives.get(db);
  if (!entries) negatives.set(db, entries = new Map());
  return entries;
};
function hasNegative(db: Database, id: string): boolean {
  const entries = negatives.get(db);
  const evidence = entries?.get(id);
  if (!evidence) return false;
  const age = Date.now() - evidence.at;
  if (age < 0 || age >= NEGATIVE_TTL_MS || lifecycleRevision(evidence.host, evidence.row.thread_id) !== evidence.revision || JSON.stringify(currentLink(db, id)) !== JSON.stringify(evidence.row)) {
    entries!.delete(id);
    return false;
  }
  return true;
}

/**
 * Why a card holds one of the project's slots:
 * - `lead`: an available current lead, even idle in Planning, In Review or In Testing;
 * - `work`: a qualifying working or starting session (verified focus), a legacy worker doing card work, or a lead's slot kept through a background auto-pause (see `backgroundRetained`);
 * - `reservation`: an admitted launch whose session does not exist yet;
 * - `delivery`: a start in flight or unconfirmed (queue start, scheduled or manual start);
 * - `open_pr`: a paused card whose lead's delivery PR is still open (or its state is unknown);
 * - `turn`: a paused card whose pause a turn just ended (the dispatch gate let it through), until positive evidence settles it: the host counts the card by its own facts after the turn was accepted, or the session can no longer start (or the owner releases it).
 */
export type SlotReason = "lead" | "work" | "reservation" | "delivery" | "open_pr" | "turn";



export interface SlotHolder { taskId: string; key: string; title: string; status: string; reasons: SlotReason[] }

/** What the host says about the sessions of one card. Absent for a card means the host was not read: Work Board's own link state stands in, never an empty answer. */
export interface CardWork { working: boolean; interaction: boolean; inactive: ReadonlySet<string>; complete: boolean; focusedElsewhere?: ReadonlySet<string>; valid?: () => boolean }
export type WorkFacts = ReadonlyMap<string, CardWork>;

export interface Occupancy {
  limit: number | null; revision: number; count: number; holders: SlotHolder[];
  /** Holders whose session is not there yet: a reservation or a start in flight. */
  pending: number;
  overLimit: boolean;
  /** False when the host could not be read for some card: the count then keeps what it cannot disprove. */
  verified: boolean;
  readAt: string;
}

/**
 * The host's view of the project's cards that have sessions, through the same activity qualification the board uses. A failed read gives
 * `verified: false` and no facts; it never releases a slot.
 */
export async function readWorkFacts(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<{ facts: WorkFacts; verified: boolean }> {
  const db = bb.storage.database();
  const ids = db.prepare<[string], { id: string }>("SELECT DISTINCT t.id FROM tasks t JOIN task_threads x ON x.task_id=t.id WHERE t.project_id=? AND t.archived_at IS NULL").all(projectId).map((row) => row.id);
  if (!ids.length) return { facts: new Map(), verified: true };
  try {
    const links = store.tasks.listTaskThreadsForTasks(ids);
    const initial = new Map(links.map(link => [link.id, currentLink(db, link.id)]));
    const samples: OccupancySample[] = [];
    const metadata = await activityService(bb, store).metadata(ids, true, links, samples);
    const checked = new Map<string, { row: LinkRow; revision: number }[]>();
    const raced = new Set<string>();
    const updates: { id: string; evidence: NegativeEvidence | null }[] = [];
    store.transaction(() => {
      for (const sample of samples) {
        const { link, thread, revision } = sample;
        const previous = initial.get(link.id);
        const row = currentLink(db, link.id);
        if (!previous || !row || JSON.stringify(previous) !== JSON.stringify(row) || lifecycleRevision(bb, link.threadId) !== revision) { raced.add(link.taskId); continue; }
        if (thread) {
          const executing = thread.status === "active" && thread.runtime.displayStatus === "active" && thread.archivedAt == null && thread.deletedAt == null;
          updates.push({ id: link.id, evidence: executing ? null : { row, revision, host: bb, at: Date.now() } });
        }
        const group = checked.get(link.taskId) ?? [];
        group.push({ row, revision });
        checked.set(link.taskId, group);
      }
    });
    const entries = negativeMap(db);
    for (const update of updates) {
      entries.delete(update.id);
      if (update.evidence) {
        while (entries.size >= MAX_NEGATIVE_LINKS) entries.delete(entries.keys().next().value!);
        entries.set(update.id, update.evidence);
      }
    }
    const facts = new Map<string, CardWork>();
    let verified = raced.size === 0;
    for (const [taskId, activity] of metadata) {
      const complete = activity.diagnostics?.complete === true;
      if (!complete) verified = false;
      facts.set(taskId, {
        working: activity.sessions.some((session) => session.role === "worker" && session.state === "working"),
        interaction: activity.sessions.some((session) => session.role === "worker" && session.state === "waiting-owner"),
        inactive: new Set((activity.diagnostics?.inactiveSessions ?? []).map((session) => session.threadId)),
        focusedElsewhere: new Set(activity.sessions.filter(session => session.role === "worker" && session.state === "attached" && session.diagnostics?.threadStatus === "active" && session.diagnostics?.runtimeStatus === "active" && session.diagnostics?.focusedTaskId != null && session.diagnostics.focusedTaskId !== taskId).map(session => session.threadId)),
        complete: complete && !raced.has(taskId),
        valid: () => (checked.get(taskId) ?? []).every(({ row, revision }) => lifecycleRevision(bb, row.thread_id) === revision && JSON.stringify(currentLink(db, row.id)) === JSON.stringify(row)) && (checked.get(taskId)?.length ?? 0) === (db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM task_threads WHERE task_id=?").get(taskId)?.n ?? 0),
      });
    }
    return { facts, verified };
  } catch (error) {
    bb.log.warn(`Active-card occupancy could not read the host: ${errorMessage(error)}`);
    return { facts: new Map(), verified: false };
  }
}

/**
 * Whether the host facts cover every card of the project that has a link and could hold a slot now. The facts are read before the transaction, so a card that joined the tracker meanwhile has
 * no entry, and the count then stands on Work Board's own records for it: such a count is not one a comparison may call verified.
 */
export function factsCover(db: Database, projectId: string, facts: WorkFacts): boolean {
  return db.prepare<[string], { id: string }>(
    `SELECT DISTINCT t.id FROM tasks t JOIN projects p ON p.id=t.project_id JOIN task_threads x ON x.task_id=t.id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")}`).all(projectId).every((row) => facts.has(row.id));
}

/**
 * What-if inputs: `paused` counts a card as paused, `resumed` counts it as not paused (its pauses are about to end), `working` counts it as doing card work
 * (a turn is about to start on a session of it). `ignorePauses` are pause rows about to end, counted as already gone. `ignoreLaunchId` is the start row a Spawn Gate attempt is being admitted for.
 */
export interface OccupancyOptions { paused?: ReadonlySet<string>; resumed?: ReadonlySet<string>; working?: ReadonlySet<string>; ignoreLaunchId?: string; ignoreClaims?: boolean; ignorePauses?: ReadonlySet<string> }

const idSet = <T>(rows: T[], pick: (row: T) => string) => new Set(rows.map(pick));

/**
 * The project's slot holders from Work Board's own records plus the host facts read before (never inside a transaction). Synchronous, so a start can
 * read it and reserve in the same local transaction. Not counted: closed or archived cards, epics, manager-only
 * or inherited parent attachments, historical leads, and a card that only waits on the owner.
 */
export function computeOccupancy(db: Database, projectId: string, facts?: WorkFacts, verified = true, nowMs = Date.now(), options: OccupancyOptions = {}): Occupancy {
  const now = new Date(nowMs).toISOString();
  const cards = db.prepare<[string], { id: string; key: string; title: string; status: string }>(
    `SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status FROM tasks t JOIN projects p ON p.id=t.project_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} ORDER BY t.number`).all(projectId);
  const inProject = "task_id IN (SELECT id FROM tasks WHERE project_id=?)";
  const leads = new Map(db.prepare<[string], { task_id: string; thread_id: string }>(`SELECT task_id, thread_id FROM task_threads WHERE role='lead' AND historical_lead=0 AND ${inProject}`).all(projectId).map((row) => [row.task_id, row.thread_id]));
  const localWork = new Map<string, { id: string; thread_id: string }[]>();
  for (const row of db.prepare<[string], { id: string; task_id: string; thread_id: string }>(`SELECT id, task_id, thread_id FROM task_threads WHERE live_status IN ('starting','working') AND ${workerAttachmentSql("task_threads")} AND ${inProject}`).all(projectId)) {
    const threads = localWork.get(row.task_id) ?? [];
    threads.push(row);
    localWork.set(row.task_id, threads);
  }
  const reserved = idSet(db.prepare<[string], { task_id: string }>("SELECT task_id FROM active_card_reservations WHERE project_id=? AND state IN ('reserved','unknown')").all(projectId), (row) => row.task_id);
  // Spawn Gate's unresolved attempts hold the slot they were admitted under, in the tracker they were admitted in: by the snapshot, not by where the card is now.
  const gateHeld = new Map(db.prepare<[string], { task_id: string; task_key: string }>("SELECT task_id, task_key FROM active_card_gate_attempts WHERE project_id=? AND state IN ('reserved','unknown','attachment_pending') AND slot<>'exempt'").all(projectId).map((row) => [row.task_id, row.task_key] as const));
  // An attempt an owner-approved close has released in Work Board whose completion row is not written yet still holds the slot it was admitted under (Spawn Gate's side may still be
  // open). It is keyed by card like every holder, so a card that holds a slot some other way is counted once.
  for (const closed of closeIncompleteAttempts(db, projectId)) if (closed.slot !== "exempt") gateHeld.set(closed.taskId, closed.taskKey);
  // `ignoreLaunchId`: the start row a Spawn Gate attempt is being admitted for. It is that attempt's own pre-reserve record, not a slot already held.
  // A row with no launch id (one a legacy start left) is never the row being ignored.
  const inFlight = idSet(db.prepare<[string, string | null, string | null, string], { task_id: string }>(
    `SELECT task_id FROM scheduled_starts WHERE project_id=? AND (? IS NULL OR launch_id IS NOT ?) AND (state IN ('launching','unknown') OR (state='launched' AND attached=0))
     UNION SELECT task_id FROM queue_starts WHERE project_id=? AND state IN ('sending','unknown')`).all(projectId, options.ignoreLaunchId ?? null, options.ignoreLaunchId ?? null, projectId), (row) => row.task_id);
  // `ignorePauses` are rows about to end (a what-if): they count as already gone.
  const pauseRows = db.prepare<[string], { id: string; task_id: string; signal: string; until: string | null }>(`SELECT id, task_id, signal, until FROM task_pauses WHERE applied=1 AND signal<>'held' AND ${inProject}`).all(projectId)
    .filter((row) => !options.ignorePauses?.has(row.id));
  const paused = idSet(pauseRows.filter((row) => row.until === null || row.until > now), (row) => row.task_id);
  // A background auto-pause the card's own session runs keeps the slot its lead would otherwise lose to that pause. The evidence is the pause row itself: applied, automatic, not past its deadline,
  // on a current nonterminal lead or worker link of the same card (never a manager, an inherited reference, a retired lead or a detached or finished link). A background row that is not evidence
  // (a manager's, say) gives no hold of its own and does not take one away. The card keeps the slot only when no other kind of pause is on it: a manual or owner-question pause keeps its ordinary
  // effect, and a manual pause past its deadline that is still there (its end waits for the resume admission) is still that pause, so a background row seen beside it never owns the slot it released.
  const evidenceRows = new Map(db.prepare<[string, string], { id: string; thread_id: string }>(
    `SELECT p.id, p.thread_id FROM task_pauses p JOIN task_threads x ON x.task_id=p.task_id AND x.thread_id=p.thread_id
     WHERE p.source='auto' AND p.signal='background' AND p.applied=1 AND (p.until IS NULL OR p.until>?) AND x.live_status NOT IN ('completed','failed')
       AND ((x.role='lead' AND x.historical_lead=0) OR ${workerAttachmentSql("x")}) AND p.${inProject}`).all(now, projectId).map((row) => [row.id, row.thread_id] as const));
  // The threads whose qualifying episodes keep each card's slot (the originating identity, so the host's facts can rule one out).
  const backgroundRetained = new Map<string, string[]>();
  if (evidenceRows.size) {
    const vetoed = idSet(pauseRows.filter((row) => row.signal !== "background"), (row) => row.task_id);
    for (const row of pauseRows) {
      const origin = evidenceRows.get(row.id);
      if (origin !== undefined && !vetoed.has(row.task_id)) backgroundRetained.set(row.task_id, [...(backgroundRetained.get(row.task_id) ?? []), origin]);
    }
  }
  const blocked = idSet(db.prepare<[string], { task_id: string }>(`SELECT DISTINCT d.task_id FROM task_dependencies d JOIN tasks t ON t.id=d.task_id JOIN tasks b ON b.id=d.blocking_task_id WHERE t.project_id=? AND NOT ${isDoneIn("b")}`).all(projectId), (row) => row.task_id);
  const waitingOwner = idSet(db.prepare<[string], { id: string }>(`SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.project_id=? AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${UNANSWERED_QUESTION}) OR (p.require_recap_approval='on' AND ${RECAP_WAITING}))`).all(projectId), (row) => row.id);
  // A delivery is a link the card confirmed as `delivers` and did not exclude (the link schema's own fields). A merged or closed PR is resolved; a PR whose state is
  // unavailable (no snapshot, or a failed refresh) stays open, since unknown data never releases a counted card. Related, design, unconfirmed and excluded links are not deliveries.
  const openPr = idSet(db.prepare<[string], { task_id: string }>(
    `SELECT DISTINCT l.task_id FROM task_pr_links l JOIN tasks t ON t.id=l.task_id LEFT JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity
     WHERE t.project_id=? AND json_extract(l.payload,'$.confirmed')=1 AND COALESCE(json_extract(l.payload,'$.excluded'),0)=0 AND json_extract(l.payload,'$.role')='delivers'
       AND (s.payload IS NULL OR s.error IS NOT NULL OR json_extract(s.payload,'$.state') NOT IN ('merged','closed'))`).all(projectId), (row) => row.task_id);

  // A turn the dispatch gate let through, whose session the host may not show yet: persisted in the same transaction that ended the pause, so a second dispatch or a reserve sees it.
  const claimed = options.ignoreClaims ? new Set<string>() : idSet(db.prepare<[string], { task_id: string }>("SELECT task_id FROM active_card_turn_claims WHERE project_id=?").all(projectId), (row) => row.task_id);

  const holders: SlotHolder[] = [];
  for (const card of cards) {
    const reasons: SlotReason[] = [];
    if (reserved.has(card.id) || gateHeld.has(card.id)) reasons.push("reservation");
    if (inFlight.has(card.id)) reasons.push("delivery");
    const seen = facts?.get(card.id);
    // Unknown never silently releases: without a complete host answer, the link's own working/starting state still counts.
    const valid = seen?.valid?.() ?? true;
    if (!valid) verified = false;
    if ((valid && seen?.working) || ((!seen || !seen.complete || !valid) && (localWork.get(card.id) ?? []).some(link => !hasNegative(db, link.id) && (!valid || !seen?.focusedElsewhere?.has(link.thread_id))))) reasons.push("work");
    const lead = leads.get(card.id);
    const isPaused = (paused.has(card.id) || Boolean(options.paused?.has(card.id))) && !options.resumed?.has(card.id);
    if (options.working?.has(card.id) && !reasons.includes("work")) reasons.push("work");
    if (!isPaused && claimed.has(card.id)) reasons.push("turn");
    if (isPaused) { if (openPr.has(card.id)) reasons.push("open_pr"); }
    else if (lead && (!valid || !seen?.inactive.has(lead))) reasons.push("lead");
    // Owner input as the only thing outstanding releases an idle lead. The interaction signal counts only when the host read was complete.
    const ownerWait = waitingOwner.has(card.id) || Boolean(valid && seen?.complete && seen.interaction && !seen.working);
    // An open delivery is outstanding work beside the owner's input: it keeps the slot.
    const ownerReleases = ownerWait && !blocked.has(card.id) && !openPr.has(card.id) && !reasons.some((reason) => reason === "reservation" || reason === "delivery" || reason === "work" || reason === "turn");
    if (ownerReleases) {
      const index = reasons.indexOf("lead");
      if (index >= 0) reasons.splice(index, 1);
    }
    // The pause alone took the lead's slot: it stays, once, under the existing `work` reason. The hypothetical resumed view drops it (the pauses it would end no longer hold the slot),
    // and a lead that the ordinary rules would not count (unavailable, or released while only the owner is awaited) gives nothing.
    // An origin the host confirms inactive (archived, deleted or gone: valid facts only) is an obsolete episode, not work; another live origin may still keep the hold. Without valid facts the local row stands.
    if (isPaused && !reasons.includes("work") && lead && (!valid || !seen?.inactive.has(lead)) && !ownerReleases && (backgroundRetained.get(card.id) ?? []).some((origin) => !valid || !seen?.inactive.has(origin))) reasons.push("work");
    if (reasons.length) holders.push({ taskId: card.id, key: card.key, title: card.title, status: card.status, reasons });
  }
  // A card that closed, moved, was archived or deleted keeps its attempt's slot (an epic is exempt and holds none).
  const listed = new Set(cards.map((card) => card.id));
  for (const [taskId, key] of gateHeld) {
    if (listed.has(taskId)) continue;
    const now = db.prepare<[string], { project_id: string; type: string }>("SELECT project_id, type FROM tasks WHERE id=?").get(taskId);
    if (now?.project_id === projectId && now.type === "epic") continue;
    holders.push({ taskId, key, title: key, status: "closed", reasons: ["reservation"] });
  }
  const { limit, revision } = getLimit(db, projectId);
  return {
    limit, revision, count: holders.length, holders,
    pending: holders.filter((holder) => holder.reasons.some((reason) => reason === "reservation" || reason === "delivery")).length,
    overLimit: limit !== null && holders.length > limit, verified, readAt: now,
  };
}
