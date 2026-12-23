import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { HugeiconsIcon } from "@hugeicons/react";
import Loading03Icon from "@hugeicons/core-free-icons/Loading03Icon";
import AlertCircleIcon from "@hugeicons/core-free-icons/AlertCircleIcon";
import HelpCircleIcon from "@hugeicons/core-free-icons/HelpCircleIcon";
import Clock01Icon from "@hugeicons/core-free-icons/Clock01Icon";
import PauseCircleIcon from "@hugeicons/core-free-icons/PauseCircleIcon";
import Alert01Icon from "@hugeicons/core-free-icons/Alert01Icon";
import { ACTIVITY_LABELS as labels, type TaskActivity } from "../shared/task-activity.js";

const icons = { error: AlertCircleIcon, "waiting-owner": HelpCircleIcon, queued: Clock01Icon, paused: PauseCircleIcon } as const;

/** The activity line inside an open card; the board and the list show `CardStateLine`. */
export function TaskActivityIndicator({ activity }: { activity?: TaskActivity }) {
  if (!activity?.state) return null;
  const { state, workingCount, attachedCount, terminalWarning, hasFailure } = activity;
  const detail = [
    ...(activity.diagnostics ? [activity.diagnostics.explanation] : []),
    ...(terminalWarning ? ["Warning: work continues on a done or canceled card"] : []),
    ...(hasFailure ? ["Linked thread failed"] : []),
  ].join("\n");
  const label = labels[state] + (state === "working" && attachedCount > 1 ? ` · ${workingCount}/${attachedCount}` : "");
  const color = state === "working" ? "text-success" : state === "error" ? "text-destructive" : state === "waiting-owner" ? "text-warning" : "text-muted-foreground";
  return <TooltipProvider delayDuration={300}><Tooltip><TooltipTrigger asChild><span tabIndex={0} className={`inline-flex items-center gap-1 ${color}`} aria-label={`${label}${detail ? `: ${detail}` : ""}`}>
    {state === "working" ? <HugeiconsIcon icon={Loading03Icon} aria-hidden className="size-3 animate-spin motion-reduce:animate-none" /> : state === "attached" ? <span aria-hidden className="size-1.5 rounded-full bg-current" /> : <HugeiconsIcon icon={icons[state]} aria-hidden className="size-3" />}
    {label}
    {hasFailure && state === "working" ? <HugeiconsIcon icon={AlertCircleIcon} aria-hidden data-state="destructive" className="size-3 text-destructive" /> : null}
    {terminalWarning ? <HugeiconsIcon icon={Alert01Icon} aria-hidden data-state="warning" className="size-3 text-warning" /> : null}
  </span></TooltipTrigger><TooltipContent className="whitespace-pre-line !animate-none">{detail || label}</TooltipContent></Tooltip></TooltipProvider>;
}
