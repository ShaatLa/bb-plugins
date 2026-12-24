/**
 * Tells a card's idle lead that the card's pause was lifted, with one queued message that starts its next turn.
 *
 * Best effort: nothing is stored or retried. A lead that cannot be read, or a send that fails, gets the ordinary
 * stopped-lead reminder instead.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { computeOccupancy, type WorkFacts } from "../active-limit/occupancy";
import { getLimit } from "../active-limit/store";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { busy, readLead } from "../attention/lead-idle-host";
import { isClosedIn } from "../db/status-sql";
import { errorMessage } from "../shared/errors";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { taskMarkdownLink } from "../shared/task-link";
import { deliverWithReceipt, RESUME_MARKER_PREFIX, resumeMarker } from "../steer";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The cards whose message is being sent: the stopped-lead reminder leaves them alone meanwhile. */
const waking = new WeakMap<Database, Set<string>>();
export const resumeWakePending = (db: Database, taskId: string): boolean => waking.get(db)?.has(taskId) === true;

/** A card that is in work and not paused, with its current lead and its newest pause log entry. */
function resumedCard(db: Database, taskId: string) {
  return db.prepare<[string], { key: string; projectId: string; lead: string; logId: number }>(
    `SELECT p.prefix || '-' || t.number AS key, t.project_id AS projectId, x.thread_id AS lead, (SELECT MAX(l.id) FROM pause_log l WHERE l.task_id=t.id) AS logId
     FROM tasks t JOIN projects p ON p.id=t.project_id
       JOIN task_threads x ON x.task_id=t.id AND x.role='lead' AND x.historical_lead=0 AND x.live_status NOT IN ('completed','failed')
     WHERE t.id=? AND t.archived_at IS NULL AND t.status<>'${BACKLOG_STATUS}' AND NOT ${isClosedIn("t")}
       AND NOT EXISTS (SELECT 1 FROM task_pauses w WHERE w.task_id=t.id AND w.applied=1)`,
  ).get(taskId);
}

/** A caller declares its own `actor` and nothing verifies it, so only a known shape is repeated to the lead. */
function whoLifted(actor: string): string {
  if (actor === "owner") return "the owner";
  return /^thr_[A-Za-z0-9_-]+$/.test(actor) ? `@thread:${actor}` : "someone";
}

const footer = new RegExp(`${RESUME_MARKER_PREFIX}([^\\s:]+):(\\d+) -->\\s*$`);

/**
 * Whether a queued message to `threadId` is still true: the same lead, no pause, and no pause since the resume it
 * tells about. Undefined for a text that is not such a message.
 */
export function resumeNoticeCurrent(db: Database, text: string, threadId: string): boolean | undefined {
  const found = footer.exec(text);
  if (!found) return undefined;
  const card = resumedCard(db, found[1]!);
  return card?.lead === threadId && card.logId === Number(found[2]);
}

/**
 * Call in the same tick as the commit that ended the pause, so no reminder passes between them. `host` holds the facts
 * the caller read for its slot check. Failures are logged, never thrown.
 */
export async function notifyResumedLead(bb: BbPluginApi, input: { taskId: string; actor: string; host: { facts?: WorkFacts; verified?: boolean } }): Promise<void> {
  const { taskId, actor, host } = input;
  const db = bb.storage.database();
  const pending = waking.get(db) ?? new Set<string>();
  waking.set(db, pending);
  try {
    const card = resumedCard(db, taskId);
    if (!card || card.lead === actor) return;
    const slot = getLimit(db, card.projectId).limit !== null
      && computeOccupancy(db, card.projectId, host.facts, host.verified).holders.some((holder) => holder.taskId === taskId);
    const text = `${taskMarkdownLink(card.key)} is in work again: its pause was lifted (reported actor: ${whoLifted(actor)})${slot ? ", and it holds an active-card slot" : ""}. Continue from its Current state: \`bb work-board show ${card.key} --brief\`.`;
    pending.add(taskId);
    let seen: number | undefined;
    const receipt = await deliverWithReceipt(bb, card.lead, text, resumeMarker(taskId, card.logId), {
      fresh: true, distinctSkip: true,
      // Read right before the send: a lead that is working, or starts to, needs no message.
      verify: async () => {
        const revision = lifecycleRevision(bb, card.lead);
        const lead = await readLead(bb, card.lead);
        const running = lead.kind === "live" ? busy(lead.item) : undefined;
        if (lead.kind === "unknown" || (lead.kind === "live" && running === undefined)) bb.log.warn(`Resume notice of ${card.key}: ${card.lead} could not be read`);
        seen = revision;
        return running === false;
      },
      guard: () => {
        const now = resumedCard(db, taskId);
        return now?.lead === card.lead && now.logId === card.logId && (seen === undefined || lifecycleRevision(bb, card.lead) === seen);
      },
    });
    if (receipt.outcome === "unknown" || (receipt.outcome === "failed" && !receipt.skipped)) bb.log.warn(`Resume notice of ${card.key} to ${card.lead} was not confirmed: ${receipt.error}`);
  } catch (error) {
    bb.log.warn(`Resume notice of ${taskId} was not sent: ${errorMessage(error)}`);
  } finally {
    pending.delete(taskId);
  }
}
