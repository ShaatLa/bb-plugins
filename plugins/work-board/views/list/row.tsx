import { QueueChip } from "../../components/queue-chip";
import { ScheduleChip } from "../../components/schedule-chip";
import { shownPauses } from "../../shared/pause.js";
import { useWaitingOnOwner } from "../../shell/task-statuses.js";
import { TaskAdvisories } from "../../components/task-advisories";
import { PausedChip, TaskActivityIndicator } from "../../components/task-activity";
import { DependencyWarning } from "../../components/dependency-warning";
import { PullRequestSummary, type PrSummary } from "../../components/pr-summary";
import { memo, useState, type CSSProperties } from "react";
import type {
  Label,
  Project,
  Task,
} from "../../shared/contract.js";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ThreadHealthMarkers } from "../../components/thread-health-markers";
import { QuestionCount } from "../../components/question-count";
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
  queueTotal?: number;
  prSummary?: PrSummary;
  unansweredQuestions?: number;
  questionKinds?: { decisions: number; checks: number; recapWaiting?: boolean; planApproval?: boolean };
  task: Task;
  meta: TaskRowMeta | undefined;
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
  queueTotal,
  prSummary,
  unansweredQuestions,
  questionKinds,
  task,
  meta,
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
          "@md:flex @md:h-[34px] @md:py-0",
          pending && "opacity-70",
          isWaitingOnOwner && "border-l-[3px] border-l-warning",
        )}
      >
        <button
          type="button"
          aria-label={`Open ${task.key}: ${task.title}`}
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
          className="col-start-1 row-start-2"
        />
        <span
          className="col-start-2 row-start-2 min-w-0 truncate text-xs tabular-nums text-subtle-foreground @max-md:max-w-32 @md:w-[var(--wb-key-w,3.5rem)] @md:shrink-0"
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
        <span className="col-start-2 col-span-2 row-start-1 min-w-0 truncate text-sm @md:flex-1">
          {task.title}
        </span>
        <span className="col-start-3 row-start-2 flex min-w-0 items-center gap-1.5 justify-self-end whitespace-nowrap text-xs text-subtle-foreground @max-md:flex-wrap @max-md:justify-end @md:shrink-0">
          {task.type === "epic" ? (
            <span className={RAIL_CHIP_CLASS}>
              <Icon name="Zap" className="size-3" />
              Epic
            </span>
          ) : null}
          {planIterationHold ? <span className="text-warning" title={`${planIterationHold.used}/${planIterationHold.limit} versions after approval`}>Split or allow more revisions</span> : null}
          <TaskActivityIndicator activity={meta?.activity} pauses={shownPauses(meta?.pauses, meta?.blockedBy)} failureMarker={!!meta?.threadHealth.failed.length} />
          <PausedChip activity={meta?.activity} pauses={shownPauses(meta?.pauses, meta?.blockedBy)} />
          <QueueChip queue={meta?.queue} total={queueTotal} compactOpen={() => onOpen(task.key)} />
          <ScheduleChip start={meta?.scheduledStart} />
          <DependencyWarning blockedBy={meta?.blockedBy} />
          <TaskAdvisories items={meta?.advisories} compact />
          <ThreadHealthMarkers health={meta?.threadHealth} />
          <QuestionCount kinds={questionKinds} approvals={questionKinds?.planApproval ? 1 : 0} count={unansweredQuestions} recap={questionKinds?.recapWaiting} taskKey={task.key} />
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
