import { FastTrack } from "../../components/fast-track";
import { useWaitingOnOwner } from "../../shell/task-statuses.js";
import { CardStateLine, useCardState, type CardStateQueue } from "../../components/card-state";
import { PullRequestSummary, type PrSummary } from "../../components/pr-summary";
import { memo, useState, type CSSProperties } from "react";
import type {
  Label,
  Project,
  Task,
} from "../../shared/contract.js";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { TaskRowMeta } from "./data.js";
import { formatDueDate, partitionLabels } from "./lib.js";
import type { EditFn } from "./property-menus.js";
import {
  isBareKey,
  PriorityEditor,
  StatusEditor,
  TaskContextMenu,
} from "./property-menus.js";

const RAIL_CHIP_CLASS =
  "flex items-center gap-1 rounded-md border border-border px-1.5 py-px text-xs text-muted-foreground";

function LabelChip({ label }: { label: Label }) {
  return (
    <span className={`${RAIL_CHIP_CLASS} max-w-32`}>
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: label.color }}
      />
      <span className="truncate">{label.name}</span>
    </span>
  );
}

function LabelChipRow({
  labels,
  maxVisible,
}: {
  labels: readonly Label[];
  maxVisible: number;
}) {
  const { visible, hidden, hiddenTitle } = partitionLabels(labels, maxVisible);
  return (
    <>
      {visible.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
      {hidden.length > 0 ? (
        <span title={hiddenTitle} className={`${RAIL_CHIP_CLASS} tabular-nums`}>
          +{hidden.length}
        </span>
      ) : null}
    </>
  );
}

function LabelChips({
  task,
  labelsById,
}: {
  task: Task;
  labelsById: Map<string, Label>;
}) {
  const labels = task.labelIds.flatMap((id) => labelsById.get(id) ?? []);
  if (labels.length === 0) return null;
  return (
    <>
      <span className="hidden items-center gap-1.5 @xl:flex">
        <LabelChipRow labels={labels} maxVisible={2} />
      </span>
      <span className="flex items-center gap-1.5 @xl:hidden">
        <LabelChipRow labels={labels} maxVisible={1} />
      </span>
    </>
  );
}

interface TaskRowProps {
  prSummary?: PrSummary;
  unansweredQuestions?: number;
  /** One of them is the approval of the card's plan. */
  task: Task;
  meta: TaskRowMeta | undefined;
  queue?: CardStateQueue;
  project: Project | undefined;
  showProject: boolean;
  labelsById: Map<string, Label>;
  projectLabels: readonly Label[];
  projects: readonly Project[];
  onEdit: EditFn;
  onMoveToProject: (task: Task, projectId: string) => void;
  onOpen: (taskKey: string) => void;
  pending: boolean;
  /** Longest visible key length, so the wide-layout key column fits every key. */
  keyChars?: number;
  planIterationHold?: { used: number; limit: number };
}

export const TaskRow = memo(function TaskRow({
  prSummary,
  unansweredQuestions,
  task,
  meta,
  queue,
  project,
  showProject,
  labelsById,
  projectLabels,
  projects,
  onEdit,
  onMoveToProject,
  onOpen,
  pending,
  keyChars,
  planIterationHold,
}: TaskRowProps) {
  const waitingOnOwner = useWaitingOnOwner();
  const [openMenu, setOpenMenu] = useState<"status" | "priority" | null>(null);

  const isWaitingOnOwner = waitingOnOwner(task, unansweredQuestions ?? 0);
  const cardView = useCardState({
    unanswered: isWaitingOnOwner ? unansweredQuestions : 0,
    activity: meta?.activity,
    health: meta?.threadHealth,
    report: meta?.report,
    pauses: meta?.pauses,
    blockedBy: meta?.blockedBy,
    queue,
    queueMetadata: meta?.queue,
    scheduledStart: meta?.scheduledStart,
    advisories: meta?.advisories,
    note: planIterationHold ? `Split or allow more revisions: ${planIterationHold.used}/${planIterationHold.limit} versions after approval` : undefined,
  });
  return (
    <TaskContextMenu
      task={task}
      onEdit={onEdit}
      projectLabels={projectLabels}
      projects={projects}
      onMoveToProject={onMoveToProject}
    >
      <div
        data-task-key={task.key}
        aria-busy={pending || undefined}
        className={cn(
          "relative grid w-full grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 border-b border-border-hairline px-3.5 py-1.5 text-left transition-opacity hover:bg-state-hover",
          "@[36rem]:flex @[36rem]:h-[34px] @[36rem]:py-0",
          pending && "opacity-70",
          isWaitingOnOwner && "border-l-[3px] border-l-warning",
        )}
      >
        <button
          type="button"
          aria-label={`Open ${task.key}: ${task.title}`}
          title={!cardView.state && cardView.details.length ? cardView.details.join("\n") : undefined}
          data-state={isWaitingOnOwner ? "warning" : undefined}
          onClick={() => onOpen(task.key)}
          onKeyDown={(event) => {
            if (!isBareKey(event)) return;
            const key = event.key.toLowerCase();
            if (key === "s") {
              event.preventDefault();
              setOpenMenu("status");
            } else if (key === "p") {
              event.preventDefault();
              setOpenMenu("priority");
            }
          }}
          className="absolute inset-0 rounded-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        />
        <PriorityEditor
          task={task}
          onEdit={onEdit}
          open={openMenu === "priority"}
          onOpenChange={(next) => setOpenMenu(next ? "priority" : null)}
          className="col-start-1 row-start-2 @max-[36rem]:self-start"
        />
        <span
          className="col-start-2 row-start-2 min-w-0 truncate text-xs @max-[36rem]:self-start @max-[36rem]:leading-5 tabular-nums text-subtle-foreground @max-[36rem]:max-w-32 @[36rem]:w-[var(--wb-key-w,3.5rem)] @[36rem]:shrink-0"
          style={keyChars ? ({ "--wb-key-w": `${keyChars + 1}ch` } as CSSProperties) : undefined}
        >
          {task.key}
        </span>
        <StatusEditor
          task={task}
          onEdit={onEdit}
          open={openMenu === "status"}
          onOpenChange={(next) => setOpenMenu(next ? "status" : null)}
          className="col-start-1 row-start-1"
        />
        <span className="col-start-2 col-span-2 row-start-1 min-w-0 truncate text-sm @[36rem]:flex-1">
          {task.title}
        </span>
        <span className="col-start-3 row-start-2 flex min-w-0 items-center gap-1.5 justify-self-end whitespace-nowrap text-xs text-subtle-foreground @max-[36rem]:justify-self-stretch @max-[36rem]:flex-wrap @max-[36rem]:justify-end @[36rem]:shrink-0">
          {/* First in the rail, so a narrow row keeps it on the key's line when the rest wraps. */}
          <CardStateLine view={cardView} onClick={() => onOpen(task.key)} className="relative max-w-full @max-[36rem]:h-5 @[36rem]:max-w-56" />
          {task.planExemption?.active ? <FastTrack /> : null}
          {task.type === "epic" ? (
            <span className={RAIL_CHIP_CLASS}>
              <Icon name="Zap" className="size-3" />
              Epic
            </span>
          ) : null}
          <PullRequestSummary summary={prSummary} />
          <LabelChips task={task} labelsById={labelsById} />
          {task.dueDate !== null ? (
            <span className={`${RAIL_CHIP_CLASS} shrink-0 tabular-nums`}>
              <Icon name="Clock" className="size-3 shrink-0" />
              {formatDueDate(task.dueDate)}
            </span>
          ) : null}
          {showProject && project !== undefined ? (
            <span
              aria-hidden
              title={project.name}
              className="size-2.5 shrink-0 rounded-sm"
              style={{ backgroundColor: project.color }}
            />
          ) : null}
        </span>
      </div>
    </TaskContextMenu>
  );
});
