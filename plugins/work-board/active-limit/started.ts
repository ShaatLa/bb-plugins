/**
 * Which cards of a project count as started, the cap on how many may be, and the rule a card gets a slot by. All from Work Board's records and one
 * occupancy the caller computed: nothing here reads the host.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isClosedIn } from "../db/status-sql";
import { freedSlotMode } from "../queue/auto-settings";
import { queuePhase, zoneOf } from "../queue/store";
import { FREED_SLOT_MODE_NAMES, STARTED_CAP_FACTOR, type SlotRule } from "../shared/active-limit";
import { resolveRoles, ROLE_DEFAULTS } from "../shared/status-roles";
import type { SlotHolder } from "./occupancy";
import { getLimit } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export interface CardState {
  urgent: boolean;
  status: string;
  /** Started by the records alone, whether or not the card holds a slot now: outside Backlog, with a lead, past the start statuses, or planned by a step that ran. */
  started: boolean;
  /** Waits only for a date: a manual pause with no awaited event, its deadline ahead and no resume asked. */
  dateOnly: boolean;
}

/** The open cards of a project (epics aside). `ignoreLaunchId`: the planning launch being admitted does not make its own card started. */
export function cardStates(db: Database, projectId: string, options: { ignoreLaunchId?: string | undefined; taskId?: string; nowMs?: number } = {}): Map<string, CardState> {
  const zone = zoneOf(db, projectId);
  const launch = options.ignoreLaunchId ?? null, task = options.taskId ?? null;
  const rows = db.prepare<(string | null)[], { id: string; status: string; priority: string; lead: number; stepped: number; dated: number }>(
    `SELECT t.id, t.status, t.priority,
       EXISTS (SELECT 1 FROM task_threads x WHERE x.task_id=t.id AND x.role='lead' AND x.historical_lead=0) AS lead,
       EXISTS (SELECT 1 FROM scheduled_starts s WHERE s.task_id=t.id AND s.step IS NOT NULL AND (? IS NULL OR s.launch_id IS NOT ?) AND (s.thread_id IS NOT NULL OR s.state IN ('launching','unknown'))) AS stepped,
       (EXISTS (SELECT 1 FROM task_pauses a WHERE a.task_id=t.id AND a.applied=1 AND a.signal='manual' AND a.wait_pr IS NULL AND a.wait_task_id IS NULL AND a.until>?)
         AND NOT EXISTS (SELECT 1 FROM task_pause_resume_requests r WHERE r.task_id=t.id)) AS dated
     FROM tasks t WHERE t.project_id=? AND (? IS NULL OR t.id=?) AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")}`)
    .all(launch, launch, new Date(options.nowMs ?? Date.now()).toISOString(), projectId, task, task);
  return new Map(rows.map((row) => [row.id, {
    urgent: row.priority === "urgent", status: row.status, dateOnly: Boolean(row.dated),
    started: row.status !== ROLE_DEFAULTS.newCardStatus && Boolean(row.lead || row.stepped || queuePhase(zone, row.status) === "work"),
  }]));
}

export interface StartCap {
  started: ReadonlySet<string>;
  /** Null with the limit off: nothing is capped. */
  cap: number | null;
  /** Cards left out of the count because they only wait for a date. */
  datePaused: number;
  /** Whether the cap holds back a new start of the card: never an urgent or already started one. */
  capped(taskId: string): boolean;
}

/** `holders` come from the caller's occupancy; `notHolding` are the holders a what-if added for starts that have not happened. */
export function startCap(db: Database, projectId: string, holders: readonly SlotHolder[], options: { ignoreLaunchId?: string | undefined; notHolding?: ReadonlySet<string> } = {}): StartCap {
  const cards = cardStates(db, projectId, { ignoreLaunchId: options.ignoreLaunchId });
  const holding = new Set(holders.map((holder) => holder.taskId).filter((id) => !options.notHolding?.has(id)));
  const started = new Set<string>();
  let datePaused = 0;
  for (const [taskId, card] of cards) {
    if (holding.has(taskId)) started.add(taskId);
    else if (card.started && card.dateOnly) datePaused++;
    else if (card.started) started.add(taskId);
  }
  const { limit } = getLimit(db, projectId);
  const cap = limit === null ? null : limit * STARTED_CAP_FACTOR;
  return { started, cap, datePaused, capped: (taskId) => cap !== null && started.size >= cap && !started.has(taskId) && cards.get(taskId)?.urgent === false };
}

/** Which statuses are the project's review or testing ones: a card there has its last step left. */
export function lastStepOf(db: Database, projectId: string): (status: string) => boolean {
  const roles = resolveRoles(zoneOf(db, projectId));
  return (status) => status === roles.review || status === roles.testing;
}

/**
 * The audit cause of a new slot, starting with the rule that gave it. Read it before the grant writes a reservation or an attempt, or a new card reads as started; the
 * returned function then words the cause. `holders` are of the count the grant was judged by; with them an urgent start past the started cap says so.
 */
export function slotRuling(db: Database, projectId: string, taskId: string, options: { ignoreLaunchId?: string | undefined; holders?: readonly SlotHolder[] } = {}): (cause: string) => string {
  const mode = freedSlotMode(db, projectId);
  const card = cardStates(db, projectId, { taskId, ignoreLaunchId: options.ignoreLaunchId }).get(taskId);
  const rule: SlotRule = card?.urgent ? "Urgent" : card && mode === "finish_first" && lastStepOf(db, projectId)(card.status) ? "Last step" : card?.started ? "Started" : "New";
  let exempt = "";
  if (rule === "Urgent" && options.holders) {
    const { cap, started } = startCap(db, projectId, options.holders, { ignoreLaunchId: options.ignoreLaunchId });
    if (cap !== null && started.size >= cap && !started.has(taskId)) exempt = ", exempt from started cap";
  }
  return (cause) => `${rule}: ${cause} (${FREED_SLOT_MODE_NAMES[mode]}${exempt})`;
}
