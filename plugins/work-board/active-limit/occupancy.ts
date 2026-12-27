import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { activityService, type BackgroundView, type LinkAttribution, type OccupancySample } from "../activity";
import { focusRevision, lifecycleRevision } from "../activity/lifecycle-revision";
import { workerAttachmentSql } from "../activity/qualification";
import { UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { errorMessage } from "../shared/errors";
import { ROLE_DEFAULTS } from "../shared/status-roles";
import { closeIncompleteAttempts } from "./gate-store";
import { conservativeHeld, episodeHeld, episodeToken, forgetEpisodesExcept, observeEpisode } from "./background-episodes";
import { pendingCards } from "./pending-start";
import { getLimit } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type LinkRow = { id: string; task_id: string; thread_id: string; role: string | null; historical_lead: number; link_origin: string | null; preset_name: string; live_status: string; updated_at: string };
type CheckedLink = { row: LinkRow; revision: number; focus: number };
type ProjectSets = { blocked: Set<string>; waitingOwner: Set<string>; openPr: Set<string> };
const factEvidence = new WeakMap<WorkFacts, { db: Database; host: BbPluginApi; projectId: string; checked: Map<string, CheckedLink[]>; sets?: { revision: string; value: ProjectSets } }>();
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

/** The built-in first status, named only through the workflow roles' own defaults: an idle lead there is parked work and holds no slot. The ID is meant, so a renamed label changes nothing. */
const BACKLOG: string = ROLE_DEFAULTS.newCardStatus;

/**
 * Why a card holds one of the project's slots:
 * - `lead`: an available current lead, even idle in Planning, In Review or In Testing (not in Backlog, where an idle lead is parked work);
 * - `work`: a qualifying session executing and positively on this card's work in its current accepted turn (a matching claim, the accepted request's dispatch marker, or the child's own spawn input), a lead's slot kept through a background auto-pause (see `backgroundRetained`),
 *   or the current lead's running turn on a card paused for an open question;
 * - `reservation`: an admitted launch whose session does not exist yet;
 * - `delivery`: a start in flight or unconfirmed (queue start, scheduled or manual start);
 * - `open_pr`: a paused card whose lead's delivery PR is still open (or its state is unknown);
 * - `turn`: a card a turn the dispatch gate let through is taking off a pause (still paused until that turn starts), until positive evidence settles it: the host counts the card by its own facts after the turn was accepted, or the session can no longer start (or the owner releases it).
 */
export type SlotReason = "lead" | "work" | "reservation" | "delivery" | "open_pr" | "turn";



export interface SlotHolder { taskId: string; key: string; title: string; status: string; reasons: SlotReason[] }
export interface UnresolvedDiagnostic { taskId: string; key: string; threadId: string; reasonCode: string; reason: string; recovery: string }

/** What the host says about the sessions of one card. Absent for a card means the host was not read: Work Board's own link state stands in, never an empty answer. */
export interface CardWork {
  /** A qualifying session that is executing and is positively on this card's work in its current accepted turn. An attachment, an old `live_status` or a single link is never enough. */
  working: boolean; interaction: boolean; inactive: ReadonlySet<string>; complete: boolean;
  /** Sessions in a turn that is not waiting on an interaction and is not clearly another card's: it need not be positively this card's (a child's report carries no card). */
  running?: ReadonlySet<string>;
  pendingDelivery?: boolean;
  evidenceUnverified?: boolean;
  /** The applied automatic background pauses (by row) whose episode keeps this card's slot: an attributed typed row is active, or its handoff window after the end is open. */
  backgroundHeld?: ReadonlyMap<string, string>;
  backgroundConservative?: ReadonlySet<string>;
  /** Attribution is not settled for a session that may be executing (an unreadable or raced view): the card may hold a slot this read cannot show. */
  unresolved?: boolean;
  diagnostic?: Omit<UnresolvedDiagnostic, "taskId" | "key">;
  valid?: () => boolean;
}
export type WorkFacts = ReadonlyMap<string, CardWork>;

export interface Occupancy {
  limit: number | null; revision: number; count: number; holders: SlotHolder[];
  /** Holders whose session is not there yet: a reservation or a start in flight. */
  pending: number;
  overLimit: boolean;
  /** False when the host could not be read for some card, or could not show which card a possibly running session works on: the count may be short and is not proof that a slot is free. */
  verified: boolean;
  /** Cards that hold nothing now but might hold a slot through a session whose work this read could not attribute. A count with any such card is not proof that a slot is free. */
  unresolvedTaskIds: string[];
  unresolved: UnresolvedDiagnostic[];
  proofUnverified: boolean;
  proofTaskIds: string[];
  readAt: string;
}

/**
 * The host's view of the project's cards that have sessions, through the same activity qualification the board uses. A failed read gives
 * `verified: false` and no facts; it never releases a slot.
 */
export async function readWorkFacts(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<{ facts: WorkFacts; verified: boolean }> {
  const db = bb.storage.database();
  const ids = db.prepare<[string], { id: string }>(`SELECT DISTINCT t.id FROM tasks t JOIN task_threads x ON x.task_id=t.id JOIN projects p ON p.id=t.project_id WHERE t.project_id=? AND t.archived_at IS NULL AND NOT ${isClosedIn("t")}`).all(projectId).map((row) => row.id);
  if (!ids.length) return { facts: new Map(), verified: true };
  try {
    const links = store.tasks.listTaskThreadsForTasks(ids);
    const initial = new Map(links.map(link => [link.id, currentLink(db, link.id)]));
    const samples: OccupancySample[] = [];
    const metadata = await activityService(bb, store).metadata(ids, true, links, samples);
    // A wholly failed host read is different from a successful empty response.
    if (samples.length > 0 && samples.every(sample => sample.readFailed)) return { facts: new Map(), verified: false };
    const checked = new Map<string, CheckedLink[]>();
    const raced = new Set<string>();
    const unresolvedTasks = new Set<string>();
    const failedEvidence = new Set<string>();
    const diagnostics = new Map<string, NonNullable<CardWork["diagnostic"]>>();
    const diagnose = (taskId: string, threadId: string, reasonCode: string, reason: string, recovery: string) => {
      if (!diagnostics.has(taskId)) diagnostics.set(taskId, { threadId, reasonCode, reason, recovery });
    };
    const attributions = new Map<string, LinkAttribution>();
    // A current qualifying link (not a finished one): whatever its stored status says, evidence about it that is unreadable or invalidated leaves its card unresolved, unless current evidence shows it inactive.
    const worker = db.prepare<[string], { q: number }>(`SELECT (${workerAttachmentSql("x")} AND x.live_status NOT IN ('completed','failed')) AS q FROM task_threads x WHERE x.id=?`);
    // An unreadable view of a qualifying link: its work cannot be attributed, and no card is credited with it. A readable one that shows the thread executing is `unknown` only when attribution failed.
    const mayExecute = (sample: OccupancySample, row: LinkRow | undefined) => sample.thread ? sample.thread.status === "active" || sample.thread.runtime.displayStatus === "active" : Boolean(row && !hasNegative(db, row.id));
    const updates: { id: string; evidence: NegativeEvidence | null }[] = [];
    store.transaction(() => {
      for (const sample of samples) {
        const { link, thread, revision } = sample;
        const previous = initial.get(link.id);
        const row = currentLink(db, link.id);
        if (!previous || !row || JSON.stringify(previous) !== JSON.stringify(row) || lifecycleRevision(bb, link.threadId) !== revision || focusRevision(bb, link.threadId) !== sample.focusRevision) {
          raced.add(link.taskId);
          // A view that was overtaken may have missed an execution that began meanwhile, whatever the older answer or the stored status said: a qualifying link is unresolved.
          if (worker.get(link.id)?.q) unresolvedTasks.add(link.taskId);
          if (worker.get(link.id)?.q) failedEvidence.add(link.taskId);
          diagnose(link.taskId, link.threadId, "raced", "Observation changed", "Retry observation.");
          continue;
        }
        attributions.set(`${link.taskId}:${link.threadId}`, sample.attribution);
        if (worker.get(link.id)?.q && !thread) failedEvidence.add(link.taskId);
        if (worker.get(link.id)?.q && (sample.attribution === "pending" || (sample.attribution === "unknown" && mayExecute(sample, row)))) {
          unresolvedTasks.add(link.taskId);
          diagnose(link.taskId, link.threadId, sample.attribution === "pending" ? "spawn_incomplete" : "focus_unavailable", sample.attribution === "pending" ? "Spawn history incomplete" : "Work focus unavailable", sample.attribution === "unknown" && sample.turnIdentifiable ? "activity-start" : "Wait for host events and retry.");
        }
        if (thread) {
          const executing = thread.status === "active" && thread.runtime.displayStatus === "active" && thread.archivedAt == null && thread.deletedAt == null;
          const background = db.prepare<[string, string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND thread_id=? AND signal='background' AND applied=1").get(link.taskId, link.threadId);
          updates.push({ id: link.id, evidence: executing || sample.attribution === "pending-confirmed" || background ? null : { row, revision, host: bb, at: Date.now() } });
        }
        const group = checked.get(link.taskId) ?? [];
        group.push({ row, revision, focus: sample.focusRevision });
        checked.set(link.taskId, group);
      }
    });
    // A card whose links changed under the read (an attachment that appeared, a role or status that moved) may now have a worker the sample never saw.
    for (const taskId of raced)
      for (const row of db.prepare<[string], { id: string }>(`SELECT id FROM task_threads WHERE task_id=? AND live_status NOT IN ('completed','failed') AND ${workerAttachmentSql("task_threads")}`).all(taskId))
        if (!hasNegative(db, row.id)) unresolvedTasks.add(taskId);
    const entries = negativeMap(db);
    for (const update of updates) {
      entries.delete(update.id);
      if (update.evidence) {
        while (entries.size >= MAX_NEGATIVE_LINKS) entries.delete(entries.keys().next().value!);
        entries.set(update.id, update.evidence);
      }
    }
    // Background episodes: each applied automatic pause is read against the host's typed rows. The memory it updates is the handoff's only source.
    const heldEpisodes = new Map<string, Map<string, string>>();
    const conservativeEpisodes = new Map<string, Set<string>>();
    const evidence = backgroundEvidence(db, projectId, new Date().toISOString());
    forgetEpisodesExcept(db, projectId, new Set(evidence.map((row) => row.id)));
    if (evidence.length) {
      const views = await activityService(bb, store).background(evidence.map((row) => row.thread_id)).catch(() => new Map<string, BackgroundView>());
      for (const row of evidence) {
        let view = views.get(row.thread_id);
        // A view the host's lifecycle or the explicit focus has moved past since it began is not current evidence.
        if (view && (lifecycleRevision(bb, row.thread_id) !== view.revision || focusRevision(bb, row.thread_id) !== view.focusRevision)) view = undefined;
        if (!view?.readable) {
          failedEvidence.add(row.task_id);
          diagnose(row.task_id, row.thread_id, "background_unreadable", "Background evidence unavailable", "background-recheck");
        }
        const reading = observeEpisode(db, { pauseId: row.id, projectId, taskId: row.task_id, threadId: row.thread_id, link: linkSignature(db, row.task_id, row.thread_id), view });
        if (reading.held && reading.token) heldEpisodes.set(row.task_id, (heldEpisodes.get(row.task_id) ?? new Map<string, string>()).set(row.id, reading.token));
        if (reading.conservative) conservativeEpisodes.set(row.task_id, (conservativeEpisodes.get(row.task_id) ?? new Set<string>()).add(row.id));
        if (reading.unresolved) { unresolvedTasks.add(row.task_id); diagnose(row.task_id, row.thread_id, "background_unreadable", "Background evidence unavailable", "background-recheck"); }
      }
    }
    const facts = new Map<string, CardWork>();
    // Unresolved attribution is judged where it matters, per card, by `computeOccupancy` (a card that holds a slot anyway loses nothing to it): it is not folded into this flag.
    let verified = raced.size === 0;
    for (const [taskId, activity] of metadata) {
      const complete = activity.diagnostics?.complete === true;
      if (!complete) verified = false;
      facts.set(taskId, {
        working: activity.sessions.some((session) => session.role === "worker" && session.state === "working" && attributions.get(`${taskId}:${session.threadId}`) === "attributed"),
        running: new Set(activity.sessions.filter((session) => session.role === "worker" && session.state === "working" && attributions.get(`${taskId}:${session.threadId}`) !== "elsewhere").map((session) => session.threadId)),
        pendingDelivery: links.some(link => link.taskId === taskId && attributions.get(`${taskId}:${link.threadId}`) === "pending-confirmed"),
        interaction: activity.sessions.some((session) => session.role === "worker" && session.state === "waiting-owner" && attributions.get(`${taskId}:${session.threadId}`) === "attributed"),
        inactive: new Set((activity.diagnostics?.inactiveSessions ?? []).map((session) => session.threadId)),
        unresolved: unresolvedTasks.has(taskId),
        evidenceUnverified: failedEvidence.has(taskId),
        diagnostic: diagnostics.get(taskId),
        backgroundHeld: heldEpisodes.get(taskId) ?? new Map<string, string>(),
        backgroundConservative: conservativeEpisodes.get(taskId) ?? new Set<string>(),
        complete: complete && !raced.has(taskId),
        valid: () => (checked.get(taskId) ?? []).every(({ row, revision, focus }) => lifecycleRevision(bb, row.thread_id) === revision && focusRevision(bb, row.thread_id) === focus && JSON.stringify(currentLink(db, row.id)) === JSON.stringify(row)) && (checked.get(taskId)?.length ?? 0) === (db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM task_threads WHERE task_id=?").get(taskId)?.n ?? 0),
      });
    }
    factEvidence.set(facts, { db, host: bb, projectId, checked });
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
 * The identity of the link a background episode was admitted under: the episode is valid only while the same attachment stands with the same role and origin and is not finished. The live status
 * and its write time are not part of it: they change with every turn, also with the one the host starts when the command ends.
 */
export const linkSignature = (db: Database, taskId: string, threadId: string): string => JSON.stringify(db.prepare<[string, string], Record<string, unknown>>(
  "SELECT id, role, historical_lead, link_origin, live_status IN ('completed','failed') AS finished FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, threadId) ?? null);

/**
 * What-if inputs: `paused` counts a card as paused, `resumed` counts it as not paused (its pauses are about to end), `working` counts it as doing card work
 * (a turn is about to start on a session of it). `ignorePauses` are pause rows about to end, counted as already gone. `ignoreLaunchId` is the start row a Spawn Gate attempt is being admitted for.
 */
export interface OccupancyOptions { /** Facts-less callers that need proof: a card whose own records say a worker is starting or working, with no host read to attribute it, is unresolved. */ hintsUnresolved?: boolean; paused?: ReadonlySet<string>; resumed?: ReadonlySet<string>; working?: ReadonlySet<string>; ignoreLaunchId?: string; ignoreClaims?: boolean; ignorePauses?: ReadonlySet<string>; /** Capture which of these paused cards would hold a slot if resumed. */ resumeHolders?: Map<string, boolean> }

const idSet = <T>(rows: T[], pick: (row: T) => string) => new Set(rows.map(pick));

/**
 * The applied automatic background pauses that can be evidence: not past their deadline, on a current nonterminal lead or worker link of the same card (never a manager, an inherited reference,
 * a retired lead or a detached or finished link).
 */
export function backgroundEvidence(db: Database, projectId: string, now: string): { id: string; task_id: string; thread_id: string }[] {
  return db.prepare<[string, string], { id: string; task_id: string; thread_id: string }>(
    `SELECT p.id, p.task_id, p.thread_id FROM task_pauses p JOIN task_threads x ON x.task_id=p.task_id AND x.thread_id=p.thread_id
     WHERE p.source='auto' AND p.signal='background' AND p.applied=1 AND (p.until IS NULL OR p.until>?) AND x.live_status NOT IN ('completed','failed')
       AND ((x.role='lead' AND x.historical_lead=0) OR ${workerAttachmentSql("x")}) AND p.task_id IN (SELECT id FROM tasks WHERE project_id=?)`).all(now, projectId);
}

/**
 * The project's slot holders from Work Board's own records plus the host facts read before (never inside a transaction). Synchronous, so a start can
 * read it and reserve in the same local transaction. Not counted: closed or archived cards, epics, manager-only
 * or inherited parent attachments, historical leads, and a card that only waits on the owner while its lead is in no turn.
 */
export function computeOccupancy(db: Database, projectId: string, facts?: WorkFacts, verified = true, nowMs = Date.now(), options: OccupancyOptions = {}): Occupancy {
  const now = new Date(nowMs).toISOString();
  // Validate one host sample with one link read, instead of re-reading every link and count for every card on each occupancy calculation.
  const evidence = facts && factEvidence.get(facts);
  const validity = new Map<string, boolean>();
  if (evidence && evidence.db === db && evidence.projectId === projectId) {
    const current = new Map<string, LinkRow[]>();
    for (const row of db.prepare<[string], LinkRow>("SELECT id, task_id, thread_id, role, historical_lead, link_origin, preset_name, live_status, updated_at FROM task_threads WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)").all(projectId)) {
      const links = current.get(row.task_id) ?? [];
      links.push(row); current.set(row.task_id, links);
    }
    for (const taskId of facts!.keys()) {
      const expected = evidence.checked.get(taskId) ?? [];
      const links = current.get(taskId) ?? [];
      const byId = new Map(links.map(row => [row.id, row]));
      validity.set(taskId, expected.length === links.length && expected.every(({ row, revision, focus }) => lifecycleRevision(evidence.host, row.thread_id) === revision && focusRevision(evidence.host, row.thread_id) === focus && JSON.stringify(byId.get(row.id)) === JSON.stringify(row)));
    }
  }
  const isValid = (taskId: string) => validity.get(taskId) ?? facts?.get(taskId)?.valid?.() ?? true;
  const cards = db.prepare<[string], { id: string; key: string; title: string; status: string }>(
    `SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status FROM tasks t JOIN projects p ON p.id=t.project_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} ORDER BY t.number`).all(projectId);
  const inProject = "task_id IN (SELECT id FROM tasks WHERE project_id=?)";
  const leads = new Map(db.prepare<[string], { task_id: string; thread_id: string }>(`SELECT task_id, thread_id FROM task_threads WHERE role='lead' AND historical_lead=0 AND ${inProject}`).all(projectId).map((row) => [row.task_id, row.thread_id]));
  // The current qualifying links of each card, whatever their stored status says: that status is a hint, never evidence of inactivity.
  const localWork = new Map<string, { id: string; thread_id: string; live_status: string }[]>();
  for (const row of db.prepare<[string], { id: string; task_id: string; thread_id: string; live_status: string }>(`SELECT id, task_id, thread_id, live_status FROM task_threads WHERE live_status NOT IN ('completed','failed') AND ${workerAttachmentSql("task_threads")} AND ${inProject}`).all(projectId)) {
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
     UNION SELECT task_id FROM queue_starts WHERE project_id=? AND (state IN ('sending','unknown') OR (state='sent' AND hold='open'))`).all(projectId, options.ignoreLaunchId ?? null, options.ignoreLaunchId ?? null, projectId), (row) => row.task_id);
  // `ignorePauses` are rows about to end (a what-if): they count as already gone.
  const pauseRows = db.prepare<[string], { id: string; task_id: string; signal: string; until: string | null; event: number }>(`SELECT id, task_id, signal, until, signal='manual' AND (wait_pr IS NOT NULL OR wait_task_id IS NOT NULL) AS event FROM task_pauses WHERE applied=1 AND signal<>'held' AND ${inProject}`).all(projectId)
    .filter((row) => !options.ignorePauses?.has(row.id));
  // A manual pause that names an event holds its card out of the count for as long as the row is there, also past its deadline: the card takes a slot by being admitted back.
  const eventWait = idSet(pauseRows.filter((row) => row.event), (row) => row.task_id);
  const paused = idSet(pauseRows.filter((row) => row.event || row.until === null || row.until > now), (row) => row.task_id);
  const manualPaused = idSet(pauseRows.filter((row) => row.signal === "manual"), (row) => row.task_id);
  // A background auto-pause the card's own session runs keeps the slot its lead would otherwise lose to that pause. The evidence is the pause row itself: applied, automatic, not past its deadline,
  // on a current nonterminal lead or worker link of the same card (never a manager, an inherited reference, a retired lead or a detached or finished link). A background row that is not evidence
  // (a manager's, say) gives no hold of its own and does not take one away. The card keeps the slot only when no other kind of pause is on it: a manual or owner-question pause keeps its ordinary
  // effect, and a manual pause past its deadline that is still there (its end waits for the resume admission) is still that pause, so a background row seen beside it never owns the slot it released.
  const evidenceRows = new Map(backgroundEvidence(db, projectId, now).map((row) => [row.id, row.thread_id] as const));
  // The threads whose qualifying episodes keep each card's slot (the originating identity, so the host's facts can rule one out).
  const backgroundRetained = new Map<string, { rowId: string; origin: string }[]>();
  if (evidenceRows.size) {
    const vetoed = idSet(pauseRows.filter((row) => row.signal !== "background"), (row) => row.task_id);
    for (const row of pauseRows) {
      const origin = evidenceRows.get(row.id);
      if (origin !== undefined && !vetoed.has(row.task_id)) backgroundRetained.set(row.task_id, [...(backgroundRetained.get(row.task_id) ?? []), { rowId: row.id, origin }]);
    }
  }
  const setsRevision = evidence && evidence.db === db && evidence.projectId === projectId
    ? JSON.stringify([db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n, db.pragma("data_version", { simple: true })]) : null;
  let sets = setsRevision !== null && evidence?.sets?.revision === setsRevision ? evidence.sets.value : undefined;
  // A delivery is a link the card confirmed as `delivers` and did not exclude (the link schema's own fields). A merged or closed PR is resolved; a PR whose state is
  // unavailable (no snapshot, or a failed refresh) stays open, since unknown data never releases a counted card. A stored `merged` is final, so a later failed refresh
  // does not reopen it; a closed PR can be reopened. Related, design, unconfirmed and excluded links are not deliveries.
  if (!sets) {
    const blocked = idSet(db.prepare<[string], { task_id: string }>(`SELECT DISTINCT d.task_id FROM task_dependencies d JOIN tasks t ON t.id=d.task_id JOIN tasks b ON b.id=d.blocking_task_id WHERE t.project_id=? AND NOT ${isDoneIn("b")}`).all(projectId), (row) => row.task_id);
    const waitingOwner = idSet(db.prepare<[string], { id: string }>(`SELECT t.id FROM tasks t WHERE t.project_id=? AND EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${UNANSWERED_QUESTION})`).all(projectId), (row) => row.id);
    const openPr = idSet(db.prepare<[string], { task_id: string }>(
      `SELECT DISTINCT l.task_id FROM task_pr_links l JOIN tasks t ON t.id=l.task_id LEFT JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity
       WHERE t.project_id=? AND json_extract(l.payload,'$.confirmed')=1 AND COALESCE(json_extract(l.payload,'$.excluded'),0)=0 AND json_extract(l.payload,'$.role')='delivers'
         AND (s.payload IS NULL OR (COALESCE(json_extract(s.payload,'$.state'),'') <> 'merged' AND (s.error IS NOT NULL OR json_extract(s.payload,'$.state') NOT IN ('merged','closed'))))`).all(projectId), (row) => row.task_id);
    sets = { blocked, waitingOwner, openPr };
    // A write from another connection during the reads prevents reuse; the current calculation retains its normal snapshot semantics.
    if (setsRevision !== null && evidence && setsRevision === JSON.stringify([db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n, db.pragma("data_version", { simple: true })])) evidence.sets = { revision: setsRevision, value: sets };
  }
  const { blocked, waitingOwner, openPr } = sets;

  // A turn the dispatch gate let through, whose session the host may not show yet: persisted when it was let through, so a second dispatch or a reserve sees it.
  const claimed = options.ignoreClaims ? new Set<string>() : idSet(db.prepare<[string], { task_id: string }>("SELECT task_id FROM active_card_turn_claims WHERE project_id=?").all(projectId), (row) => row.task_id);
  // Its card is still paused until the turn starts.
  const pending = pendingCards(db);

  const holders: SlotHolder[] = [];
  const unresolvedTaskIds: string[] = [];
  const unresolved: UnresolvedDiagnostic[] = [];
  let proofUnverified = facts !== undefined && facts.size === 0 && !verified;
  const proofTaskIds: string[] = [];
  for (const card of cards) {
    const seen = facts?.get(card.id);
    // Unknown never silently releases: without a complete host answer, the link's own working/starting state still counts.
    const valid = isValid(card.id);
    if (!valid) verified = false;
    // Only a session positively on this card's work counts. An attachment, an old link state or a session working elsewhere never does; a view that could not attribute a possibly executing session is
    // reported as unresolved (below) and credits no card.
    // A card the read did not cover (the host read failed, or it joined the tracker meanwhile), or whose facts failed final validation, may have a qualifying session nobody could check: possible, not counted.
    // With no host facts at all (a facts-less caller that asked for proof) only a link the records say is starting or working counts; with facts, any qualifying link of an invalid or unreadable view does.
    const hinted = (localWork.get(card.id) ?? []).some((link) => !hasNegative(db, link.id) && (facts !== undefined || link.live_status === "starting" || link.live_status === "working"));
    const evidenceFailed = seen?.evidenceUnverified === true || (facts !== undefined && !seen && (localWork.get(card.id)?.length ?? 0) > 0) || (facts !== undefined && !valid && hinted);
    const maybe = (facts !== undefined || options.hintsUnresolved === true) && (seen === undefined ? hinted : seen.unresolved === true || (!valid && hinted));
    const lead = leads.get(card.id);
    const leadTurn = Boolean(valid && lead && seen?.running?.has(lead));
    const isPaused = (paused.has(card.id) || Boolean(options.paused?.has(card.id))) && !options.resumed?.has(card.id);
    const evaluate = (isPaused: boolean) => {
      const reasons: SlotReason[] = [];
      if (reserved.has(card.id) || gateHeld.has(card.id)) reasons.push("reservation");
      if (inFlight.has(card.id)) reasons.push("delivery");
      if (valid && seen?.working) reasons.push("work");
      if (seen?.pendingDelivery && !reasons.includes("delivery")) reasons.push("delivery");
      if (options.working?.has(card.id) && !reasons.includes("work")) reasons.push("work");
      if (claimed.has(card.id) && (!isPaused || pending.has(card.id))) reasons.push("turn");
      if (isPaused) { if (openPr.has(card.id) && !eventWait.has(card.id)) reasons.push("open_pr"); }
      else if (lead && card.status !== BACKLOG && (!valid || !seen?.inactive.has(lead))) reasons.push("lead");
      // Owner input as the only thing outstanding releases an idle lead. A lead in a turn keeps the slot: it may be working on a part the question does not block. The interaction signal counts only when the host read was complete.
      const ownerWait = waitingOwner.has(card.id) || Boolean(valid && seen?.complete && seen.interaction && !seen.working);
      // An open delivery is outstanding work beside the owner's input: it keeps the slot.
      const ownerReleases = ownerWait && !leadTurn && !blocked.has(card.id) && !openPr.has(card.id) && !reasons.some((reason) => reason === "reservation" || reason === "delivery" || reason === "work" || reason === "turn");
      if (ownerReleases) {
        const index = reasons.indexOf("lead");
        if (index >= 0) reasons.splice(index, 1);
      }
      // The question's own pause does not take the slot from a lead in a turn. A manual pause keeps its effect.
      if (isPaused && leadTurn && waitingOwner.has(card.id) && !manualPaused.has(card.id) && card.status !== BACKLOG && !reasons.includes("work")) reasons.push("work");
      // The pause alone took the lead's slot: it stays, once, under the existing `work` reason. The hypothetical resumed view drops it (the pauses it would end no longer hold the slot),
      // and a lead that the ordinary rules would not count (unavailable, or released while only the owner is awaited) gives nothing.
      // An origin the host confirms inactive (archived, deleted or gone: valid facts only) is an obsolete episode, not work; another live origin may still keep the hold. Without valid facts the local row stands.
      if (isPaused && !reasons.includes("work") && lead && card.status !== BACKLOG && (!valid || !seen?.inactive.has(lead)) && !ownerReleases && (backgroundRetained.get(card.id) ?? []).some(({ rowId, origin }) => valid && seen ? episodeToken(db, rowId, nowMs) !== null && seen.backgroundHeld?.get(rowId) === episodeToken(db, rowId, nowMs) && !seen.inactive.has(origin) : episodeHeld(db, rowId, nowMs))) reasons.push("work");
      if (isPaused && !reasons.includes("work") && (backgroundRetained.get(card.id) ?? []).some(({ rowId, origin }) => conservativeHeld(db, rowId, linkSignature(db, card.id, origin)) && (!valid || !facts || (seen?.backgroundConservative?.has(rowId) && !seen.inactive.has(origin))))) reasons.push("work");
      return { reasons, ownerReleases };
    };
    const { reasons, ownerReleases } = evaluate(isPaused);
    if (options.resumeHolders?.has(card.id)) options.resumeHolders.set(card.id, evaluate(false).reasons.length > 0);
    if (!reasons.length && evidenceFailed && !ownerReleases) { proofUnverified = true; proofTaskIds.push(card.id); }
    if (reasons.length) holders.push({ taskId: card.id, key: card.key, title: card.title, status: card.status, reasons });
    else if (maybe && !ownerReleases) {
      unresolvedTaskIds.push(card.id);
      const link = (localWork.get(card.id) ?? [])[0];
      const diagnostic = (valid ? seen?.diagnostic : undefined) ?? { threadId: link?.thread_id ?? "unknown", reasonCode: valid ? "host_unreadable" : "raced", reason: valid ? "Host evidence unavailable" : "Observation changed", recovery: "Wait for the host and retry." };
      const recovery = diagnostic.recovery === "activity-start" ? `In that session run bb work-board activity start ${card.key}` : diagnostic.recovery === "background-recheck" ? `Retry host read, or run bb work-board pause ${card.key} --reason "recheck" --for 1m` : diagnostic.recovery;
      unresolved.push({ taskId: card.id, key: card.key, ...diagnostic, recovery });
    }
  }
  if (unresolvedTaskIds.length) verified = false;
  if (proofUnverified && !unresolved.length) {
    const card = cards.find(item => facts?.get(item.id)?.evidenceUnverified === true || (facts !== undefined && !facts.has(item.id) && (localWork.get(item.id)?.length ?? 0) > 0) || !isValid(item.id)) ?? cards.find(item => (localWork.get(item.id)?.length ?? 0) > 0);
    const link = card && localWork.get(card.id)?.[0];
    if (card && link) {
      const diagnostic = facts?.get(card.id)?.diagnostic;
      const recovery = diagnostic?.recovery === "background-recheck" ? `Retry host read, or run bb work-board pause ${card.key} --reason "recheck" --for 1m` : "Wait for the host and retry.";
      unresolved.push({ taskId: card.id, key: card.key, threadId: diagnostic?.threadId ?? link.thread_id, reasonCode: diagnostic?.reasonCode ?? "host_unreadable", reason: diagnostic?.reason ?? "Host evidence unavailable", recovery });
    }
  }
  // A card that closed, moved, was archived or deleted keeps its attempt's slot (an epic is exempt and holds none). So does a delivery to a session that is still in flight or held:
  // it counts in the project it was started in, by card, once, whatever became of the card or its queue place (a send whose result is unknown included).
  const listed = new Set(cards.map((card) => card.id));
  /** One holder per task across the original-project sources (queue delivery, Gate attempt): a second source only adds its reason. */
  const fallback = (taskId: string, key: string, reason: SlotReason) => {
    const existing = holders.find((holder) => holder.taskId === taskId);
    if (existing) { if (!existing.reasons.includes(reason)) existing.reasons.push(reason); return; }
    holders.push({ taskId, key, title: key, status: "closed", reasons: [reason] });
  };
  for (const row of db.prepare<[string, string], { task_id: string; key: string | null }>(
    `SELECT DISTINCT q.task_id, (SELECT p.prefix || '-' || t.number FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=q.task_id) AS key FROM queue_starts q
     WHERE q.project_id=? AND (q.state IN ('sending','unknown') OR (q.state='sent' AND q.hold='open')) AND q.task_id NOT IN (SELECT id FROM tasks WHERE project_id=? AND archived_at IS NULL AND type<>'epic' AND NOT ${isClosedIn("tasks")})`).all(projectId, projectId)) {
    if (listed.has(row.task_id)) continue;
    fallback(row.task_id, row.key ?? row.task_id, "delivery");
  }
  for (const [taskId, key] of gateHeld) {
    if (listed.has(taskId)) continue;
    const now = db.prepare<[string], { project_id: string; type: string }>("SELECT project_id, type FROM tasks WHERE id=?").get(taskId);
    if (now?.project_id === projectId && now.type === "epic") continue;
    fallback(taskId, key, "reservation");
  }
  const { limit, revision } = getLimit(db, projectId);
  return {
    limit, revision, count: holders.length, holders,
    pending: holders.filter((holder) => holder.reasons.some((reason) => reason === "reservation" || reason === "delivery")).length,
    overLimit: limit !== null && holders.length > limit, verified, unresolvedTaskIds, unresolved, proofUnverified, proofTaskIds, readAt: now,
  };
}
