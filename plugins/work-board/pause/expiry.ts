import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { taskMarkdownLink } from "../shared/task-link";
import { createOnceNotices, SURFACE_AFTER_MS, type NoticeRow, type Why } from "../notices/once";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type PauseNoticeRow = NoticeRow & { pause_id: string; reason: string; started_at: string; until: string; expired_at: string };
export { SURFACE_AFTER_MS };
const markerOf = (pauseId: string) => `<!-- work-board-pause-expiry:${pauseId} -->`;

/** Use the expired end to find its immediately preceding matching start; identical starts need log order, not timestamp alone. */
export function supersededExpiry(db: Database, row: Pick<PauseNoticeRow, "pause_id" | "task_id" | "started_at" | "reason" | "setter" | "until" | "expired_at">): boolean {
  return !!db.prepare<[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string], { found: number }>(`SELECT 1 AS found WHERE EXISTS
    (SELECT 1 FROM task_pauses WHERE task_id=? AND signal='manual' AND id<>? AND started_at>=?) OR EXISTS
    (SELECT 1 FROM pause_log WHERE task_id=? AND signal='manual' AND event='start' AND (at>? OR (at=? AND id>(SELECT id FROM pause_log WHERE task_id=? AND signal='manual' AND event='start' AND at=? AND thread_id=? AND detail=? AND until=? AND id<(SELECT id FROM pause_log WHERE task_id=? AND signal='manual' AND event='end' AND end_reason IN ('expired','signal_cleared') AND pause_started_at=? AND signal_thread_id=? AND detail=? AND until=? ORDER BY ABS(julianday(at)-julianday(?)), id LIMIT 1) ORDER BY id DESC LIMIT 1))))`)
    .get(row.task_id, row.pause_id, row.started_at, row.task_id, row.started_at, row.started_at, row.task_id, row.started_at, row.setter, row.reason, row.until, row.task_id, row.started_at, row.setter, row.reason, row.until, row.expired_at);
}

/** The first sentence of the message the setter of a manual pause gets: a row recorded before its deadline tells of the awaited event, any other of the expiry. */
export function noticeLead(row: PauseNoticeRow): string {
  const ended = row.expired_at < row.until ? `ended: the awaited event happened at ${row.expired_at}` : `expired at ${row.until}`;
  return `The manual pause on ${taskMarkdownLink(row.task_key)} ${ended}. It waited for: ${row.reason}. Set by ${row.setter} at ${row.started_at}.`;
}

export function noticeText(db: Database, row: PauseNoticeRow, why: Why): string {
  const others = [...new Set(db.prepare<[string], { signal: string }>("SELECT signal FROM task_pauses WHERE task_id=? AND applied=1").all(row.task_id).map(other => other.signal))];
  return [
    noticeLead(row),
    others.length ? `Other pauses on the card are still active: ${others.join(", ")}.` : "",
    why === "archived" ? `You get this because ${row.setter} is archived or gone.` : why === "none" ? `You get this because ${row.setter} is archived or gone and no live parent was found.` : why === "owner" ? "You get this because the pause was set by the owner, not by a thread." : "",
  ].filter(Boolean).join(" ");
}

/** Prove the immutable notice body, allowing only the optional lines the expiry sender itself writes. */
export function isExpiryBody(row: PauseNoticeRow, body: string): boolean {
  const first = noticeLead(row);
  if (!body.startsWith(first)) return false;
  let rest = body.slice(first.length);
  const extra = /^ Other pauses on the card are still active: (?:manual|background|held|owner_question)(?:, (?:manual|background|held|owner_question))*\./.exec(rest)?.[0];
  if (extra) rest = rest.slice(extra.length);
  return ["", ` You get this because ${row.setter} is archived or gone.`, ` You get this because ${row.setter} is archived or gone and no live parent was found.`, " You get this because the pause was set by the owner, not by a thread."].includes(rest);
}

/** Sends what the expired manual pauses owe. One pass at a time, so a row is never claimed twice; failures are logged, never thrown. */
export const drainPauseExpiryNotices = createOnceNotices<PauseNoticeRow>({ table: "pause_expiry_notices", key: "pause_id", order: "expired_at", label: "Pause expiry notice", marker: row => markerOf(row.pause_id), text: noticeText,
  superseded: supersededExpiry,
  // An owner-set pause that runs out goes to the manager, who acts for the owner; a thread-set one that nobody can be told about is written on the card.
  managerFallback: row => row.setter === "owner" });
