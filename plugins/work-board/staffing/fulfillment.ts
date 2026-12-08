import type { ClaimBinding } from "../shared/staffing";
import { choiceLabel, type StaffingChoice } from "../shared/staffing-pair";
import { staffingBindingV2, type StaffingBindingV2 } from "../shared/staffing-v2";
import { roleChoice, type Database, type RoleRow } from "./store";

/** The attachment states of a card's role holder that count as live; the same list gates every start. */
export const CARD_ROLE_LIVE = "('starting','working','idle')";

/** The profile or pair a launch's claim asked for; null for an explicit provider, model and effort. */
export function bindingChoice(binding: ClaimBinding | StaffingBindingV2): StaffingChoice | null {
  if (binding.kind === "automatic") return "profileKey" in binding ? binding.profileKey : binding.selection;
  const chosen = binding.selection;
  return chosen.kind === "profile" ? chosen.profileKey : chosen.kind === "pair" ? { strength: chosen.strength, effort: chosen.effort } : null;
}

/**
 * `match`: the confirmed launch ran the agreed variant (v1: the same profile; v2: the same strength and effort in the accepted binding, with the same actual effort).
 * `mismatch`: it ran another one. `unknown`: no receipt, or it does not say (a manual attachment, an explicit start, an imported launch, another protocol).
 */
export type Verdict = "match" | "mismatch" | "unknown";
/** `fenced`: the launch's attachment is not confirmed and not released, so detaching the session does not free the role (the host must show it gone). */
export interface HolderCheck { threadId: string; verdict: Verdict; actual: string; fenced?: boolean }

type LaunchRead = { profile_key: string | null; tier: string | null; provider_id: string; model_id: string; effort: string; binding: string | null; attempt_protocol: number | null; reason_code: string | null; attachment: string; fence_released_at: string | null };

/**
 * What the card's launch record says this session was started as; never read from the attachment or inferred from a model name. Only one launch of the
 * card, role and session with a confirmed attachment and no conflicting evidence on the role can prove anything: several launches, an attachment that is
 * pending or unconfirmed, or a conflict leave the variant unknown, and no row is guessed to be the latest.
 */
export function judgeHolder(db: Database, taskId: string, row: RoleRow, threadId: string): HolderCheck {
  const launches = db.prepare<[string, string, string], LaunchRead>(`SELECT l.profile_key, l.tier, l.provider_id, l.model_id, l.effort, l.attachment, l.fence_released_at, a.binding, a.protocol AS attempt_protocol, a.reason_code
    FROM staffing_launches l LEFT JOIN staffing_attempts a ON a.attempt_id=l.attempt_id WHERE l.task_id=? AND l.role=? AND l.thread_id=?`).all(taskId, row.role, threadId);
  if (!launches.length) return { threadId, verdict: "unknown", actual: "no launch receipt for this card and role" };
  if (launches.length > 1) return { threadId, verdict: "unknown", actual: "more than one launch of this session for the role" };
  const launch = launches[0]!;
  if (launch.attachment !== "confirmed") return { threadId, verdict: "unknown", actual: `launch attachment ${launch.attachment}`, fenced: launch.fence_released_at === null };
  if (launch.reason_code === "receipt_conflict" || db.prepare<[string, string]>("SELECT 1 FROM staffing_attempts WHERE task_id=? AND role=? AND reason_code='receipt_conflict' LIMIT 1").get(taskId, row.role))
    return { threadId, verdict: "unknown", actual: "conflicting launch evidence" };
  const agreed = roleChoice(row, "agreed");
  const tuple = `${launch.provider_id}/${launch.model_id} ${launch.effort}`;
  if (agreed === null) return { threadId, verdict: "unknown", actual: `${tuple}; the role has no agreed variant` };
  if (typeof agreed === "string") {
    return launch.profile_key === null ? { threadId, verdict: "unknown", actual: `${tuple}; no profile recorded` }
      : { threadId, verdict: launch.profile_key === agreed ? "match" : "mismatch", actual: `profile ${launch.profile_key}` };
  }
  let chosen: StaffingChoice | null = null;
  try { if (launch.binding && launch.attempt_protocol === 2) chosen = bindingChoice(staffingBindingV2.parse(JSON.parse(launch.binding))); } catch { chosen = null; }
  if (chosen === null || typeof chosen === "string") return { threadId, verdict: "unknown", actual: `${tuple}${launch.tier ? ` (tier ${launch.tier})` : ""}; no strength and effort recorded` };
  const same = chosen.strength === agreed.strength && chosen.effort === agreed.effort && launch.effort === agreed.effort;
  return { threadId, verdict: same ? "match" : "mismatch", actual: `${choiceLabel(chosen)}${launch.tier ? `, tier ${launch.tier}` : ""}, effort ${launch.effort}` };
}

/**
 * The attached sessions an explicit `retry` released: the host showed them gone while their rows stayed. A release lasts from that retry until the role is
 * counted as fulfilled again, and only while the row is the one the retry saw (a session attached again has a new row and holds the role anew).
 */
export function releasedThreads(db: Database, taskId: string, row: RoleRow): string[] {
  if (row.state !== "agreed") return [];
  const latest = (kind: string) => db.prepare<[string, string, string], { seq: number; data: string }>("SELECT seq, data FROM staffing_events WHERE round_id=? AND role=? AND kind=? ORDER BY seq DESC LIMIT 1").get(row.round_id, row.role, kind);
  const retry = latest("fulfilled_retry_requested");
  if (!retry || retry.seq < (latest("fulfilled_elsewhere")?.seq ?? 0)) return [];
  let released: { threadId?: unknown; linkId?: unknown; attachedAt?: unknown }[];
  try { released = (JSON.parse(retry.data) as { released?: typeof released }).released ?? []; } catch { return []; }
  return released.flatMap((entry) => {
    if (typeof entry.threadId !== "string") return [];
    const link = db.prepare<[string, string], { id: string; attached_at: string }>("SELECT id, attached_at FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, entry.threadId);
    return !link || (link.id === entry.linkId && link.attached_at === entry.attachedAt) ? [entry.threadId] : [];
  });
}

/** The live holders of a card's role, by session id, each judged against the role's agreed variant; a released session is not a holder. */
export function holderChecks(db: Database, taskId: string, row: RoleRow): HolderCheck[] {
  const released = new Set(releasedThreads(db, taskId, row));
  const holders = db.prepare<[string, string], { thread_id: string }>(`SELECT thread_id FROM task_threads WHERE task_id=? AND role=? AND live_status IN ${CARD_ROLE_LIVE} ORDER BY thread_id`).all(taskId, row.role);
  return holders.filter(({ thread_id: threadId }) => !released.has(threadId)).map(({ thread_id: threadId }) => judgeHolder(db, taskId, row, threadId));
}

export const allMatch = (checks: HolderCheck[]) => checks.length > 0 && checks.every((check) => check.verdict === "match");

/**
 * A started child of the role that is not attached yet and still fences it (never a live holder): releasing a holder does not free the role while it exists.
 * A session is released by detaching only when its launch attachment is confirmed; otherwise the host must show it gone.
 */
export function unresolvedChildren(db: Database, taskId: string, role: string): string[] {
  return db.prepare<[string, string, string], { thread_id: string }>(`SELECT l.thread_id FROM staffing_launches l WHERE l.task_id=? AND l.role=? AND l.attachment IN ('pending','unconfirmed') AND l.fence_released_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM task_threads t WHERE t.task_id=? AND t.thread_id=l.thread_id) ORDER BY l.thread_id`).all(taskId, role, taskId).map((entry) => entry.thread_id);
}

/**
 * One diagnosis for a role, a card view and a reminder: the launched variant (or why it is unknown), the agreed variant, what the lead can do, and what else
 * stands in the way of a start. Null when every live holder matches. Releasing a holder only makes the agreed variant eligible; it never promises a start.
 */
export function holderDiagnosis(row: RoleRow, checks: HolderCheck[], also: string[] = []): string | null {
  const bad = checks.filter((check) => check.verdict !== "match");
  if (!bad.length) return null;
  const agreed = roleChoice(row, "agreed");
  const lines = bad.map((check) => `${check.threadId} ${check.verdict === "mismatch" ? "was launched as" : "has an unknown variant:"} ${check.actual}`).join("; ");
  const release = bad.some((check) => check.fenced)
    ? "Its attachment is not confirmed, so detaching alone does not release the role: archive the session and wait for the reconciliation pass."
    : "Finish the handover and release the role (detach or archive the session).";
  return `The ${row.role} role is held by a live session that is not confirmed to run the agreed variant. ${lines}. Agreed: ${agreed === null ? "none" : choiceLabel(agreed)}. `
    + `${release} Releasing the role only makes the agreed variant eligible: it starts when every other gate allows it.${also.length ? ` Also in the way: ${also.join(" ")}` : ""}`;
}

/** The sentence an older version wrote when it counted a live holder as fulfilling the role; the only source of a holder for a mark without structured refs. */
const LEGACY_HOLDER = /^(\S+) already holds the (executor|designer|qa) role on this card\.$/;

/** The sessions a `fulfilled_elsewhere` mark was made for: its structured refs, else the exact historical message; null when it names none (imports, manual marks). */
export function markedHolders(db: Database, roundId: string, role: string): string[] | null {
  const stored = db.prepare<[string, string], { data: string }>("SELECT data FROM staffing_events WHERE round_id=? AND role=? AND kind='fulfilled_elsewhere' ORDER BY seq DESC LIMIT 1").get(roundId, role);
  if (!stored) return null;
  let data: { holders?: unknown; detail?: unknown };
  try { data = JSON.parse(stored.data) as typeof data; } catch { return null; }
  if (Array.isArray(data.holders) && data.holders.length && data.holders.every((id) => typeof id === "string")) return [...(data.holders as string[])].sort();
  const legacy = typeof data.detail === "string" ? LEGACY_HOLDER.exec(data.detail) : null;
  return legacy && legacy[2] === role ? [legacy[1]!] : null;
}

/** `proven`: every marked holder ran the agreed variant. `wrong`: one provably did not. `unproven`: no readable holder or no receipt that says. */
export function fulfilmentProof(db: Database, taskId: string, row: RoleRow): { state: "proven" | "wrong" | "unproven"; checks: HolderCheck[] } {
  const holders = markedHolders(db, row.round_id, row.role);
  if (!holders) return { state: "unproven", checks: [] };
  const checks = holders.map((threadId) => judgeHolder(db, taskId, row, threadId));
  return { state: checks.some((check) => check.verdict === "mismatch") ? "wrong" : allMatch(checks) ? "proven" : "unproven", checks };
}
