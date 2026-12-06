import { useEffect, useState } from "react";
import { experimental_copyToClipboard } from "@get-bb/plugin-sdk/app";
import type { PlanIterationDecision, Task } from "../../shared/contract.js";
import { taskPlanMarkdownLink } from "../../shared/task-link.js";
import { formatRelativeTime } from "../activity/time.js";
import { ActorLabel, ThreadChip } from "../../components/thread-chip.js";
import { usePlanningProject, usePlanOverview } from "./data.js";
import { RecapBlock } from "./recap-block.js";
import { useOpenPlan } from "./open.js";
import { PlanStateChip } from "./state-chip.js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { QuestionLink } from "../detail/paused.js";

/** The "Plan" card of the task detail: version, state and meta; the whole card opens the plan tab. */
export function PlanCard({ task, iteration }: { task: Task; iteration?: PlanIterationDecision["decision"] }) {
  const project = usePlanningProject(task.projectId);
  const planning = project ? project.planning ?? "off" : undefined;
  // With planning off the card has no Plan section, and nothing of the plan is read.
  const overview = usePlanOverview(planning === undefined || planning === "off" ? null : task.id);
  const openPlan = useOpenPlan();
  const [copied, setCopied] = useState<"done" | "failed" | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const plan = overview.data?.plan ?? null;
  const copyLink = async () => {
    try {
      setCopied((await experimental_copyToClipboard({ text: taskPlanMarkdownLink(task.key) })) ? "done" : "failed");
    } catch {
      setCopied("failed");
    }
  };
  const noteCounts = overview.data?.noteCounts;
  const counts = noteCounts
    ? [
        noteCounts.open ? `${noteCounts.open} open note${noteCounts.open === 1 ? "" : "s"}` : "",
        noteCounts.draft ? `${noteCounts.draft} draft` : "",
        noteCounts.addressed ? `${noteCounts.addressed} addressed` : "",
      ].filter(Boolean)
    : [];
  const frame = "relative rounded-lg border bg-card p-3 shadow-2xs";
  if (planning === undefined || planning === "off") return null;
  return (
    <section aria-label="Plan" className="my-4 space-y-3">
      {overview.data === undefined ? (
        <div className={cn(frame, "border-border")}>
          {overview.error ? <p role="alert" className="text-sm text-destructive">{overview.error}</p> : <p className="text-sm text-muted-foreground">Loading plan…</p>}
        </div>
      ) : plan === null ? (
        <div className={cn(frame, "flex flex-wrap items-center gap-x-3 gap-y-2 border-dashed border-border")}>
          <Icon name="FileText" fallback="File" className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="text-sm text-muted-foreground">No plan yet</p>
            <p className="text-xs text-muted-foreground">Agents create it with <code>bb work-board plan set</code>.</p>
          </div>
          {!task.archivedAt ? <Button size="sm" variant="outline" className="h-6 px-2 text-2xs" onClick={() => openPlan(task.key, { edit: true })}>Write plan</Button> : null}
        </div>
      ) : (
        <div className={cn(frame, "border-border transition-colors hover:border-input")}>
          {/* A stretched button makes the whole card the target; the copy button sits above it. */}
          <button
            type="button"
            aria-label={`Open plan for ${task.key}`}
            className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => openPlan(task.key)}
          />
          <div className="flex items-center gap-2">
            <Icon name="FileText" fallback="File" className="size-4 shrink-0 text-muted-foreground" />
            <h3 className="text-sm font-medium">Plan</h3>
            <PlanStateChip state={plan.state} />
            <span className="ml-auto text-xs text-muted-foreground">v{plan.version}</span>
            <span role="status" className="text-xs text-muted-foreground">{copied === "done" ? "Link copied" : copied === "failed" ? "Could not copy" : ""}</span>
            <TooltipProvider delayDuration={300}>
              <Tooltip disableHoverableContent>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="relative z-10 size-7 shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label="Copy link"
                    onClick={(event) => {
                      event.stopPropagation();
                      void copyLink();
                    }}
                  >
                    <Icon name="Copy" fallback="Paperclip" className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Copy link</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Updated by <ActorLabel name={plan.updatedBy.name} threadId={plan.updatedBy.threadId} /> · <time dateTime={plan.updatedAt} title={plan.updatedAt}>{formatRelativeTime(plan.updatedAt, Date.now())}</time>
            {counts.length ? <span data-testid="note-counts"> · {counts.join(" · ")}</span> : null}
          </p>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="plan-reviewer">
            Reviewer: {plan.reviewer.kind === "thread" && plan.reviewer.threadId ? <ThreadChip threadId={plan.reviewer.threadId} /> : "owner"}
          </p>
          {iteration ? <p className={cn("relative z-10 mt-2 text-xs", iteration.held ? "text-warning" : "text-muted-foreground")}>
            {iteration.used}/{iteration.limit} versions after approval · {iteration.choice === "grant" ? (
              <>Allowed up to {iteration.allowance} versions</>
            ) : <QuestionLink className="underline" questionId={iteration.questionId}>
              {iteration.choice === "cut" ? `Allowed up to ${iteration.allowance} versions` :
                iteration.choice === "split" ? (iteration.held ? "Splitting · plan frozen" : "Splitting") : "Waiting for your decision"}
            </QuestionLink>}
          </p> : null}
          {/* Above the stretched button, so its Acknowledge button and text stay usable. */}
          {plan.recap?.body ? (
            <div className="relative z-10 mt-3">
              <RecapBlock taskId={task.id} recap={plan.recap} planState={plan.state} onStale={overview.refresh} readOnly={Boolean(task.archivedAt)} />
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
