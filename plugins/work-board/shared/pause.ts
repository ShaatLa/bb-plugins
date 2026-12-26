import { z } from "zod";

/** The cap on a background pause. A manual pause has no upper limit. */
export const MAX_PAUSE_MS = 8 * 60 * 60_000;

/** What a held or owner-question pause waits on now, as the UI links it. The stored `reason` is only a snapshot from when the pause began. */
export const pauseTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("task"), taskKey: z.string() }).strict(),
  z.object({ kind: z.literal("question"), questionId: z.string(), label: z.string(), /** Who holds the question now; absent reads as the owner. */ assignee: z.enum(["owner", "oracle"]).optional() }).strict(),
]);
export type PauseTarget = z.infer<typeof pauseTargetSchema>;

/** A pause as the card meta and the detail view read it. `targets` is set only for held and owner_question pauses. */
export const cardPauseSchema = z.object({ signal: z.string(), reason: z.string(), until: z.string().nullable(), targets: z.array(pauseTargetSchema).optional(), pendingResume: z.boolean().optional(), /** When the pause was set; a card shows it over an older report. */ startedAt: z.string().optional(), /** The awaited event of a manual pause happened and the card waits for a slot. */ eventHappened: z.boolean().optional() }).strict();
export type CardPause = z.infer<typeof cardPauseSchema>;

/** Whom a question pause waits on, as the active assignees show it. */
export function waitingOn(targets: readonly PauseTarget[]): string {
  const holders = new Set(targets.map((target) => target.kind === "question" && target.assignee === "oracle" ? "oracle" : "owner"));
  return holders.has("oracle") ? (holders.has("owner") ? "the owner and Oracle" : "Oracle") : "the owner";
}

/** The pause's reason as plain text: the items it waits on now, or the stored reason (with a note) when none is left. */
export function pauseReasonText(pause: CardPause): string {
  const targets = pause.targets;
  // Plain text (tooltips, the CLI): a Markdown link in a manual reason reads as its label.
  if (!targets) return pause.reason.replace(/\[([^\]\n]+)\]\([^)\s]*\)/g, "$1");
  if (!targets.length) return pause.signal === "held" ? "Predecessor done — the pause ends within a minute." : "Answered — the pause ends within a minute.";
  return pause.signal === "held"
    ? `Waiting on ${targets.map((target) => target.kind === "task" ? target.taskKey : "").join(", ")}`
    : `Waiting on ${waitingOn(targets)}: ${targets.map((target) => target.kind === "question" ? target.label : "").join(", ")}`;
}

export function formatLeft(until: string, now: number): string {
  const minutes = Math.floor((Date.parse(until) - now) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "less than a minute left";
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h left`;
}

export function pauseHeading(pauses: readonly CardPause[], now: number): string {
  if (!pauses.length || pauses.some(p => !p.until)) return "Paused";
  const latest = pauses.reduce((a, p) => Date.parse(p.until!) > Date.parse(a) ? p.until! : a, pauses[0]!.until!);
  return `Paused · ${formatLeft(latest, now)}`;
}

/** "in 5m", "in 3h": the time left, for a future instant. */
export function formatUntil(iso: string, nowMs: number): string {
  const minutes = Math.round((Date.parse(iso) - nowMs) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "any moment";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
}

/** One pause for a tooltip or a CLI line. */
export const EVENT_HAPPENED = "the awaited event happened, waiting for a project slot";
export const pauseLineText = (pause: CardPause): string => `${pauseReasonText(pause)}${pause.eventHappened ? `; ${EVENT_HAPPENED}` : pause.until ? `, until ${new Date(pause.until).toLocaleString()}` : ""}`;

/** The pauses a card shows as Paused: none while it is blocked (Blocked is its own state), and never a wait on a predecessor. */
export function shownPauses(pauses: readonly CardPause[] | undefined, blockedBy: readonly unknown[] | undefined): CardPause[] {
  if (blockedBy?.length) return [];
  return (pauses ?? []).filter((pause) => pause.signal !== "held");
}
