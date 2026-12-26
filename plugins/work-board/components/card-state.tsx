import { isWaiting } from "../shared/queue-place";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { HugeiconsIcon } from "@hugeicons/react";
import Loading03Icon from "@hugeicons/core-free-icons/Loading03Icon";
import AlertCircleIcon from "@hugeicons/core-free-icons/AlertCircleIcon";
import HelpCircleIcon from "@hugeicons/core-free-icons/HelpCircleIcon";
import PauseCircleIcon from "@hugeicons/core-free-icons/PauseCircleIcon";
import { cn } from "@/lib/utils";
import { StatusGlyph } from "./status-icon.js";
import { paletteColor } from "../shared/colors.js";
import type { StatusIconName, StatusColor } from "../shared/statuses.js";
import type { CardQueue, CardScheduledStart, DependencyTask, ThreadHealth } from "../shared/contract.js";
import { pauseHeading, pauseLineText, pauseReasonText, type CardPause } from "../shared/pause.js";
import { advisoryText, type TaskAdvisory } from "../shared/task-advisories.js";
import { ACTIVITY_LABELS, type TaskActivity } from "../shared/task-activity.js";
import { useNowTick } from "../views/activity/time.js";
import { formatRelativeTime } from "../views/detail/meta.js";
import { isCurrent, useThreadName } from "./queue-chip.js";

export type CardStateKind = "waiting-owner" | "error" | "report" | "paused" | "working" | "queue" | "blocked";

export type CardStateQueue = CardQueue & { readyPlace?: number };

export interface CardStateInput {
  /** Open questions and plan approvals the owner is waited on for; 0 on a closed card. */
  unanswered?: number;
  /** How many of them are plan approvals, which are not questions. */
  approvals?: number;
  activity?: TaskActivity;
  health?: ThreadHealth;
  report?: { kind: string; icon: StatusIconName; color: StatusColor; at?: string };
  pauses?: readonly CardPause[];
  blockedBy?: readonly DependencyTask[];
  queue?: CardStateQueue;
  /** The card metadata says whether its current lead has already started it. */
  queueMetadata?: CardQueue;
  /** The name of the lead whose queue the card is in. */
  queueOwner?: string;
  scheduledStart?: CardScheduledStart;
  advisories?: readonly TaskAdvisory[];
  /** An extra tooltip line a view owns. */
  note?: string;
}

export interface CardStateView {
  state: { kind: CardStateKind; label: string; report?: CardStateInput["report"] } | null;
  /** Everything the card knows, for the tooltip: what did not make it into the state line stays here. */
  details: string[];
}

/** "Starting", or a problem: "Start refused" or "Start unknown". A launched start says nothing. */
function scheduleText(start: CardScheduledStart): string | null {
  if (start.state === "refused") return "Start refused";
  if (start.state === "unknown") return "Start unknown";
  return start.state === "launching" ? "Starting" : null;
}

export const reportLabel = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " ");

/** The one state a board card or list row shows: the first that applies, in this order; of a report and a pause, the newer. */
export function cardState({ unanswered = 0, approvals = 0, activity, health, report, pauses, blockedBy, queue, queueMetadata, queueOwner, scheduledStart, advisories, note }: CardStateInput, now: number): CardStateView {
  const sessions = activity?.sessions ?? [];
  const askedInSession = sessions.some((session) => session.state === "waiting-owner");
  const failed = health?.failed ?? [];
  // A wait on a predecessor is the blocking card's own state, not a pause.
  const ownPauses = (pauses ?? []).filter((pause) => pause.signal !== "held");
  const scheduled = scheduledStart ? scheduleText(scheduledStart) : null;
  // A lead's first card is its current one and waits for no queue, unless the queue says why it has not started.
  const started = queue?.kind === "executor" && isCurrent(queue) && queue.waiting?.reason === "auto_skipped"
    && queueMetadata?.kind === "executor" && queueMetadata.threadId === queue.threadId
    && isCurrent(queueMetadata) && !queueMetadata.waiting;
  const waiting = !started && queue ? isWaiting({ ...queue, taskId: "" }) : false;
  const place = queue && !started && !waiting && queue.readyPlace !== undefined && (queue.kind === "start" || queue.waiting || !isCurrent(queue)) ? `#${queue.readyPlace} in queue` : null;
  const waits = blockedBy?.length ? `Waits for ${blockedBy[0]!.key}${blockedBy.length > 1 ? ` +${blockedBy.length - 1}` : ""}` : null;
  const queued = waits ?? (waiting ? queue?.waiting?.detail : null) ?? place ?? (activity?.state === "queued" ? ACTIVITY_LABELS.queued : null);

  // A pause set after the report is the newer word on the card.
  const outdated = ownPauses.some((pause) => Date.parse(pause.startedAt ?? "") > Date.parse(report?.at ?? ""));

  let state: CardStateView["state"] = null;
  if (unanswered > 0 || askedInSession) state = { kind: "waiting-owner", label: `Waiting for you${unanswered > 1 ? ` · ${unanswered}` : ""}` };
  else if (activity?.hasFailure || failed.length) state = { kind: "error", label: ACTIVITY_LABELS.error };
  else if (report && !outdated) state = { kind: "report", label: reportLabel(report.kind), report };
  else if (ownPauses.length) {
    const heading = pauseHeading(ownPauses, now), reason = pauseReasonText(ownPauses[0]!);
    state = { kind: "paused", label: ownPauses.every((pause) => pause.eventHappened) ? "Paused · event happened" : heading === "Paused" && reason ? `${heading} · ${reason}` : heading };
  } else if (activity?.state === "working") state = { kind: "working", label: ACTIVITY_LABELS.working };
  else if (queued) state = { kind: waits ? "blocked" : "queue", label: queued };

  const details = [
    ...(unanswered > 0 && approvals ? [`${approvals} ${approvals === 1 ? "plan" : "plans"} awaiting your approval`] : []),
    ...(unanswered > approvals ? [`${unanswered - approvals} open ${unanswered - approvals === 1 ? "question" : "questions"} for you`] : []),
    ...failed.map((entry) => `Thread ${entry.title} failed${formatRelativeTime(entry.failedAt) ? ` ${formatRelativeTime(entry.failedAt)}` : ""}`),
    ...(activity?.hasFailure && !failed.length ? ["Linked thread failed"] : []),
    ...(report ? [`Report: ${reportLabel(report.kind)}`] : []),
    ...ownPauses.map((pause) => `Paused: ${pauseLineText(pause)}`),
    ...(activity?.state && activity.state !== "paused" && activity.diagnostics ? [activity.diagnostics.explanation] : []),
    ...sessions.map((session) => `${session.title || session.threadId} (${session.role === "parent" ? "Parent thread" : "Worker"}): ${ACTIVITY_LABELS[session.state]}`),
    ...(blockedBy?.length ? [`Waiting for Done: ${blockedBy.map((task) => `${task.key} · ${task.title} (${task.status})`).join("; ")}`] : []),
    ...(scheduled ? [`${scheduled} · set by ${scheduledStart!.setter}${scheduledStart!.error ? ` · ${scheduledStart!.error}` : ""}`] : []),
    ...(waiting ? [queue!.waiting!.detail] : place ? [`${place}${queue!.waiting ? ` · ${queue!.waiting.detail}` : ""}`] : queue ? [`Current card of its queue${started || queue.readyPlace === undefined ? "" : ` (#${queue.readyPlace})`}`] : []),
    ...(queueOwner ? [`Queue of ${queueOwner}`] : []),
    ...(advisories ?? []).filter((item) => Date.parse(item.validUntil) > now - 60_000).map(advisoryText),
    ...(activity?.terminalWarning ? ["Warning: work continues on a done or canceled card"] : []),
    ...(note ? [note] : []),
  ];
  return { state, details };
}

export function useCardState(input: CardStateInput): CardStateView {
  // Empty for a card in no lead's queue, which then reads no thread.
  const queueOwner = useThreadName(input.queue?.threadId ?? "");
  return cardState({ ...input, queueOwner: queueOwner || undefined }, useNowTick());
}

// A card that only waits reads as plain text.
const icons = { "waiting-owner": HelpCircleIcon, error: AlertCircleIcon, report: null, paused: PauseCircleIcon, working: Loading03Icon, queue: null, blocked: null } as const;
const colors: Record<CardStateKind, string> = {
  "waiting-owner": "text-warning", error: "text-destructive", report: "text-foreground", paused: "text-muted-foreground",
  working: "text-success", queue: "text-muted-foreground", blocked: "text-muted-foreground",
};

/** The state on one unbroken line; a long one is cut, and its tooltip has the rest. With `onClick` it is a button, for a row it lies over. */
export function CardStateLine({ view: { state, details }, className, onClick }: { view: CardStateView; className?: string; onClick?: () => void }) {
  if (!state) return null;
  const icon = icons[state.kind];
  const detail = details.join("\n");
  const line = {
    "data-card-state": state.kind,
    "aria-label": detail ? `${state.label}: ${detail}` : state.label,
    style: state.report ? { color: paletteColor(state.report.color) } : undefined,
    className: cn("inline-flex min-w-0 items-center gap-1 whitespace-nowrap", state.kind !== "queue" && state.kind !== "blocked" && "font-medium", colors[state.kind], className),
    children: <>
      {state.report ? <StatusGlyph glyph={state.report.icon} className="size-3" /> : null}
      {icon ? <HugeiconsIcon icon={icon} aria-hidden className={cn("size-3 shrink-0", state.kind === "working" && "animate-spin motion-reduce:animate-none")} /> : null}
      <span className="truncate">{state.label}</span>
    </>,
  };
  return <TooltipProvider delayDuration={300}><Tooltip><TooltipTrigger asChild>
    {onClick ? <button type="button" onClick={onClick} {...line} /> : <span tabIndex={0} {...line} />}
  </TooltipTrigger><TooltipContent className="max-w-80 whitespace-pre-line !animate-none">{detail || state.label}</TooltipContent></Tooltip></TooltipProvider>;
}
