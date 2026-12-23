import { shownPauses } from "../../shared/pause.js";
import { sortTasks } from "../../shared/sort";
import { waitingOrder } from "../../shared/waiting-on-owner";
import { TaskAdvisories } from "../../components/task-advisories";
import { displayName } from "../../shared/display-name.js";
import { usePrSummaries, PullRequestSummary, type PrSummary } from "../../components/pr-summary";
import { PausedChip, TaskActivityIndicator } from "../../components/task-activity";
import { DependencyWarning } from "../../components/dependency-warning";
import { useTaskStatuses, useWaitingOnOwner } from "../../shell/task-statuses.js";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  type Label,
  type Task,
  type TaskStatus,
} from "../../shared/contract.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { samePolledMetadata } from "../../shell/activity-poll.js";
import { signalTaskIds } from "../../shell/signal-scheduler.js";
import { invalidateTaskDatasets } from "../../shell/task-dataset";
import { useTasksNavigation } from "../../shell/routes.js";
import { NewTaskDialog } from "../manage/new-task-dialog.js";
import {
  applyBoardMove,
  BOARD_STATUSES,
  dropIndexForLayout,
  dropNeighborsForIndex,
  placeByRank,
  type NeighborPlacement,
  restoreByNeighbors,
  updateDragState,
  visibleBoardStatuses,
} from "./drop-position.js";
import { cardLayout, cardWindow } from "./card-window";
import { PriorityIcon, StatusIcon } from "./icons.js";
import {
  EMPTY_META,
  fetchBoard,
  patchBoard,
  useBoardMetadata,
  type BoardCardMeta,
  type BoardData,
} from "./board-data.js";
import { labelFilterOptions, selectedLabelIds } from "../list/lib.js";
import { ListFilterBar, type ListFilterState } from "../list/filter-bar.js";
import {
  listPreferenceScope,
  loadListPreference,
  storeListPreference,
} from "../list/list-preference.js";
import { useLabels } from "../list/data";
import { useStatusTransitions } from "../list/transition-day.js";
import { matchesFilters } from "../list/optimistic.js";
import { QueueChip, isCurrent } from "../../components/queue-chip";
import { ScheduleChip } from "../../components/schedule-chip";
import { Button } from "@/components/ui/button";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import {
  QuestionCount,
  useQuestionCounts,
} from "../../components/question-count";

import { ThreadHealthMarkers } from "../../components/thread-health-markers";
import { DetailToasts, useDetailToasts } from "../detail/toast";
import { useDodRefusal } from "../detail/dod-refusal";
import { errorMessage } from "../../shared/errors";

const DRAG_THRESHOLD_PX = 5;

type ColumnMap = Record<TaskStatus, Task[]>;

function groupColumns(
  tasks: readonly Task[],
  statuses: readonly string[],
): ColumnMap {
  const columns: ColumnMap = Object.fromEntries(
    statuses.map((status) => [status, []]),
  );
  for (const task of tasks) (columns[task.status] ??= []).push(task);
  return columns;
}

/** The placement the server last confirmed for a card, by its saved rank when a write reported one, else by where it sat. */
interface ConfirmedMove {
  status: TaskStatus;
  /** Request order: the version of the move that reported this placement, 0 for the board the card was dragged from. */
  version: number;
  position?: number;
  index: number;
  previousId?: string;
  nextId?: string;
  /** The card as that board, reply or read had it: shown when a partial publication leaves the card out. */
  row: Task;
  /** A read that started after the placement was pinned found no such card (gone, archived, another project, nested): it stays out. */
  absent?: boolean;
}

interface CardMoves {
  confirmed: ConfirmedMove;
  /** The newest move of the card while its reply is pending: it stays on screen over any publication. */
  optimistic?: { version: number; placement: NeighborPlacement; row: Task };
  /** Versions of the moves of this card that have no reply yet. */
  pending: Set<number>;
}

/**
 * What is known of a card, kept on top of the board's publications: the placement a write confirmed or a refusal restored, and then
 * the placement (or absence) a read that started after it found. It stands until such a read replaces it, so a provisional
 * publication that may predate that read can neither undo it nor hide the card.
 */
interface PlacementOverlay {
  confirmed: ConfirmedMove;
  epoch: number;
}

/**
 * Which writes a published board is known to include: reads that started at or after a write's epoch, and for each card the newest
 * move that had been requested when the read started (a reply to such a move cannot be newer than what the read found).
 */
interface ReadStart {
  epoch: number;
  versions: ReadonlyMap<string, number>;
}

interface ReadProvenance {
  all?: ReadStart;
  cards: ReadonlyMap<string, ReadStart>;
}

/** The card where the server last confirmed it: by the saved rank when a write or read reported one, else by where it sat; or not at all. */
function confirmedPlacement(columns: ColumnMap, taskId: string, confirmed: ConfirmedMove): ColumnMap {
  if (confirmed.absent) return Object.fromEntries(Object.entries(columns).map(([status, tasks]) => [status, tasks.filter(task => task.id !== taskId)]));
  return confirmed.position !== undefined
    ? placeByRank(columns, taskId, confirmed.status, confirmed.position, confirmed.row)
    : restoreByNeighbors(columns, taskId, confirmed, confirmed.row);
}

interface DragState {
  taskId: string;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
  overStatus: TaskStatus | null;
  dropIndex: number;
}

interface TaskCardProps {
  queueTotal?: number;
  highlighted?: boolean;
  expanded?: boolean;
  onExpandedChange?: (taskId: string, expanded: boolean) => void;
  prSummary?: PrSummary;
  statusLabel?: (status: TaskStatus) => string;
  unansweredQuestions?: number;
  questionKinds?: ReadonlyMap<string, { decisions: number; checks: number; planApproval?: boolean }>;
  subtasks?: readonly Task[];
  questionCounts?: ReadonlyMap<string, number>;
  questionDetails?: ReadonlyMap<string, { newestUnansweredAt: string | null }>;
  unansweredOnly?: boolean;
  onOpenSubtask?: (task: Task) => void;

  task: Task;
  labelsById: Map<string, Label>;
  meta: BoardCardMeta;
  ghost?: boolean;
  dragging?: boolean;
  onElement?: (taskId: string, element: HTMLDivElement | null) => void;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>, task: Task) => void;
  onClick?: (task: Task) => void;
}

/** Whether two reads of a task row show the same: a single-card read carries the bodies a list row leaves out, and no card shows them. */
function sameRow(previous: Task | undefined, next: Task): boolean {
  return previous === next || samePolledMetadata({ ...previous, description: "", progressNote: null }, { ...next, description: "", progressNote: null });
}

/**
 * Whether a card would show the same. Every prop is compared by identity, except those the board rebuilds on updates that leave
 * a card as it was: its task and sub-task rows, metadata and PR summary (by value) and the question Maps (at its own ids).
 */
function sameCard(previous: TaskCardProps, next: TaskCardProps): boolean {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as (keyof TaskCardProps)[]);
  return [...keys].every((key) => {
    if (Object.is(previous[key], next[key])) return true;
    switch (key) {
      case "task":
        return sameRow(previous.task, next.task);
      case "meta":
      case "prSummary":
        return samePolledMetadata(previous[key], next[key]);
      case "subtasks":
        return previous.subtasks?.length === next.subtasks?.length && (next.subtasks ?? []).every((child, index) => sameRow(previous.subtasks?.[index], child));
      case "questionKinds":
      case "questionCounts":
      case "questionDetails":
        return [next.task, ...(next.subtasks ?? [])].every(({ id }) => samePolledMetadata(previous[key]?.get(id), next[key]?.get(id)));
      default:
        return false;
    }
  });
}

const TaskCard = memo(function TaskCard({
  queueTotal,
  highlighted = false,
  expanded = false,
  onExpandedChange,
  prSummary,
  statusLabel = displayName,
  unansweredQuestions,
  questionKinds,
  subtasks = [],
  questionCounts,
  questionDetails,
  unansweredOnly = false,
  onOpenSubtask,
  task,
  labelsById,
  meta,
  ghost = false,
  dragging = false,
  onElement,
  onPointerDown,
  onClick,
}: TaskCardProps) {
  const waitingOnOwner = useWaitingOnOwner();
  const cardRef = useCallback((element: HTMLDivElement | null) => onElement?.(task.id, element), [onElement, task.id]);
  const setExpanded = (value: boolean) => onExpandedChange?.(task.id, value);
  const childQuestions = subtasks.reduce(
    (sum, child) => sum + (questionCounts?.get(child.id) ?? 0),
    0,
  );
  const autoExpand = unansweredOnly && subtasks.some(child => waitingOnOwner(child, questionCounts?.get(child.id) ?? 0));
  useEffect(() => {
    if (autoExpand) setExpanded(true);
  }, [autoExpand]);
  const totalKinds = questionKinds && [task, ...subtasks].reduce((total, item) => {
    const kinds = questionKinds.get(item.id);
    return { decisions: total.decisions + (kinds?.decisions ?? 0), checks: total.checks + (kinds?.checks ?? 0), approvals: total.approvals + (kinds?.planApproval ? 1 : 0) };
  }, { decisions: 0, checks: 0, approvals: 0 });
  const questionTitle =
    childQuestions > 0
      ? `${questionCounts?.get(task.id) ?? 0} in this task; ${childQuestions} in sub-tasks`
      : undefined;
  const visibleSubtasks = expanded
    ? [...subtasks]
        .filter(
          (child) =>
            !unansweredOnly || waitingOnOwner(child, questionCounts?.get(child.id) ?? 0),
        )
        .sort(
          (a, b) => unansweredOnly ? waitingOrder(a, b, questionDetails) :
            Number((questionCounts?.get(b.id) ?? 0) > 0) -
              Number((questionCounts?.get(a.id) ?? 0) > 0) ||
            a.position - b.position ||
            a.id.localeCompare(b.id),
        )
    : [];
  const labels = task.labelIds
    .map((labelId) => labelsById.get(labelId))
    .filter((label): label is Label => label !== undefined);
  const isWaitingOnOwner = waitingOnOwner(task, questionCounts?.get(task.id) ?? 0);
  return (
    <div
      ref={cardRef}
      data-task-key={task.key}
      data-state={[isWaitingOnOwner && "warning", highlighted && "highlighted"].filter(Boolean).join(" ") || undefined}
      title={task.title}
      onPointerDown={onPointerDown && ((event) => onPointerDown(event, task))}
      onClick={onClick && (() => onClick(task))}
      className={cn(
        "shrink-0 rounded-lg border border-border bg-card px-2.5 py-2 shadow-2xs select-none",
        ghost ? "rotate-2 shadow-md" : "cursor-pointer hover:border-input",
        dragging && "opacity-40",
        highlighted && "ring-1 ring-primary/60",
        isWaitingOnOwner && "border-l-[3px] border-l-warning",
      )}
    >
      <div className="touch-none">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="shrink-0 tabular-nums">{task.key}</span>
            {task.progressKind && <span className="text-xs">{task.progressKind.toUpperCase()}</span>}
            {task.type === "epic" ? (
              <span className="inline-flex items-center gap-1">
                <Icon name="Zap" className="size-3" />
                Epic
              </span>
            ) : null}
            <TaskActivityIndicator activity={meta.activity} pauses={shownPauses(meta.pauses, meta.blockedBy)} failureMarker={!!meta.threadHealth?.failed.length} />
            <DependencyWarning blockedBy={meta.blockedBy} />
            <PausedChip activity={meta.activity} pauses={shownPauses(meta.pauses, meta.blockedBy)} />
            <QueueChip queue={meta.queue} total={queueTotal} />
            <ScheduleChip start={meta.scheduledStart} />
            <TaskAdvisories items={meta.advisories} compact />
            <ThreadHealthMarkers health={meta.threadHealth} />
          </div>
          {childQuestions > 0 && !ghost ? (
            <button
              type="button"
              aria-label={`Show sub-task questions for ${task.key}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setExpanded(true);
              }}
              className="rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <QuestionCount kinds={totalKinds} approvals={totalKinds?.approvals} count={unansweredQuestions} title={questionTitle} />
            </button>
          ) : (
            <QuestionCount kinds={totalKinds} approvals={totalKinds?.approvals} count={unansweredQuestions} title={questionTitle} />
          )}
        </div>
        <div className="mt-1 line-clamp-3 text-sm leading-snug font-medium">
          {task.title}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <PullRequestSummary summary={prSummary} />
          <PriorityIcon priority={task.priority} />
          {labels.map((label) => (
            <span
              key={label.id}
              className="flex items-center gap-1 rounded-md border border-border px-1.5 text-2xs text-muted-foreground"
            >
              <span
                aria-hidden
                className="size-1.5 rounded-full"
                style={{ backgroundColor: label.color }}
              />
              {label.name}
            </span>
          ))}
          {meta.subTotal > 0 ? (
            subtasks.length > 0 && !ghost ? (
              <button
                type="button"
                aria-label={`Sub-tasks of ${task.key}`}
                aria-expanded={expanded}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(!expanded);
                }}
                className="flex items-center gap-1 rounded-sm text-2xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Icon
                  name={expanded ? "ChevronDown" : "ChevronRight"}
                  className="size-3"
                />
                Sub-tasks · {meta.subDone}/{subtasks.length}
              </button>
            ) : (
              <span className="flex items-center gap-0.5 text-2xs text-muted-foreground">
                <Icon name="GitBranch" className="size-3" />
                {meta.subDone}/{meta.subTotal}
              </span>
            )
          ) : null}
          {meta.attachmentCount > 0 ? (
            <Icon
              name="Paperclip"
              className="size-3 text-muted-foreground"
              aria-label={`${meta.attachmentCount} attachments`}
            />
          ) : null}
        </div>
      </div>
      {expanded && subtasks.length > 0 && !ghost ? (
        <div
          role="list"
          aria-label={`Sub-tasks of ${task.key}`}
          className="mt-2 max-h-52 space-y-1 overflow-y-auto border-t border-border pt-2"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {visibleSubtasks.map((child) => (
            <div key={child.id} role="listitem" data-subtask-key={child.key}>
              <button
                type="button"
                aria-label={`Open sub-task ${child.key}: ${child.title}`}
                title={statusLabel(child.status)}
                onClick={() => onOpenSubtask?.(child)}
                className="flex w-full items-start gap-1.5 rounded-md p-1 text-left text-xs hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <StatusIcon projectId={child.projectId} status={child.status} className="mt-0.5" />
                <span className="min-w-0 flex-1">
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {child.key}
                  </span>
                  <span className="block break-words">{child.title}</span>
                </span>
                <QuestionCount kinds={questionKinds?.get(child.id)} approvals={questionKinds?.get(child.id)?.planApproval ? 1 : 0} count={questionCounts?.get(child.id)} />
              </button>
            </div>
          ))}
          {visibleSubtasks.length === 0 ? (
            <p className="p-1 text-xs text-muted-foreground">
              No unanswered sub-task questions.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}, sameCard);

function BoardSkeleton() {
  return (
    <DelayedLoading>
      <div className="flex h-full items-start gap-3 overflow-x-auto p-4">
        {BOARD_STATUSES.map((status) => (
          <div
            key={status}
            className="flex w-[230px] shrink-0 flex-col gap-2 p-1"
          >
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-14 w-full rounded-lg" />
          </div>
        ))}
      </div>
    </DelayedLoading>
  );
}

interface BoardViewProps {
  projectId: string;
  /** Keys of cards to outline, e.g. the tasks linked to the thread beside the board. */
  highlightKeys?: ReadonlySet<string>;
}

export function BoardView({ projectId, highlightKeys }: BoardViewProps) {
  const waitingOnOwner = useWaitingOnOwner();
  const queue = useTasksQuery(async (client) => (await client.call("projectQueueList", { projectId })).entries, ["tasks:changed"], [projectId], { projectId });
  const { ids: statusIds, label: statusLabel, roles: projectRoles } = useTaskStatuses(projectId);
  const rpc = useTasksRpc();
  const { toasts, push, dismiss } = useDetailToasts();
  const navigation = useTasksNavigation();
  const preferenceScope = listPreferenceScope(projectId, false);
  const sort = loadListPreference(preferenceScope).sort;
  const [filters, setFilters] = useState(
    () => loadListPreference(preferenceScope).filters,
  );
  useEffect(() => {
    setFilters(loadListPreference(preferenceScope).filters);
  }, [preferenceScope]);
  const changeFilters = (next: ListFilterState) => {
    storeListPreference(preferenceScope, {
      ...loadListPreference(preferenceScope),
      filters: next,
    });
    setFilters(next);
  };
  // With a day, the Status filter asks where a card moved on that day; sub-tasks that moved stand on their own and are not nested.
  const transitions = useStatusTransitions(filters.transitionDay, projectId, filters.statuses);
  const dayActive = filters.transitionDay !== undefined;
  const moveVersions = useRef(new Map<string, number>());
  const boardMoveGeneration = useRef(0);
  const cardMoves = useRef(new Map<string, CardMoves>());
  const placementOverlays = useRef(new Map<string, PlacementOverlay>());
  const writeEpoch = useRef(0);
  const boardSession = useRef(0);
  const readProvenance = useRef(new WeakMap<BoardData, ReadProvenance>());
  const board = useTasksQuery<BoardData>(
    (queryRpc, publish) => {
      const started: ReadStart = { epoch: writeEpoch.current, versions: new Map(moveVersions.current) };
      return fetchBoard(queryRpc, projectId, publish).then((data) => {
        readProvenance.current.set(data, { all: started, cards: new Map() });
        return data;
      });
    },
    ["tasks:changed", "projects:changed", "threads:changed"],
    [projectId],
    {
      projectId,
      applySignals: async (queryRpc, current, signals) => {
        const started: ReadStart = { epoch: writeEpoch.current, versions: new Map(moveVersions.current) };
        const next = await patchBoard(queryRpc, projectId, current, signals, false);
        if (next === null || next === current) return next;
        const before = readProvenance.current.get(current);
        const cards = new Map(before?.cards);
        for (const id of signalTaskIds(signals, "tasks:changed")) cards.set(id, started);
        readProvenance.current.set(next, { all: before?.all, cards });
        return next;
      },
    },
  );
  const refusal = useDodRefusal(() => { void board.refresh(); }, push, "owner");
  useEffect(() => { refusal.cancel(); }, [projectId]);

  // With a day the board shows the history's cards among all the cards: not before every page and the history are in, and never
  // a partial set after a failed page.
  const dayBlocked = dayActive && (transitions.ids === undefined || board.isLoading || board.error !== null);
  const labelQuery = useLabels([projectId]);
  const metadata = useBoardMetadata(board.data?.tasks ?? [], projectId, !board.isFetching && board.data !== undefined);
  const labelsById = useMemo(() => new Map((labelQuery.data ?? []).map((label) => [label.id, label])), [labelQuery.data]);
  const metaByTaskId = useMemo(() => {
    const map = new Map(board.data?.metaByTaskId);
    if (metadata.data) for (const [id, value] of map) map.set(id, { ...value, activity: undefined });
    for (const row of metadata.data ?? []) map.set(row.taskId, {
      ...(map.get(row.taskId) ?? EMPTY_META), workingThreads: row.taskThreads, activity: row.activity, blockedBy: row.blockedBy, pauses: row.pauses, queue: row.queue, scheduledStart: row.scheduledStart, advisories: row.advisories, threadHealth: row.threadHealth, attachmentCount: row.attachmentCount,
    });
    return map;
  }, [board.data?.metaByTaskId, metadata.data]);
  const [columns, setColumns] = useState<ColumnMap | undefined>(undefined);
  const prSummaries = usePrSummaries(board.data?.tasks ?? [], !board.isFetching && board.data !== undefined, projectId);
  const questionCounts = useQuestionCounts([
    ...(board.data?.tasks ?? []),
    ...(board.data?.subtasks ?? []),
  ], !board.isFetching && board.data !== undefined, projectId);
  const subtasksByParent = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const child of board.data?.subtasks ?? []) {
      const children = map.get(child.parentTaskId!) ?? [];
      children.push(child);
      map.set(child.parentTaskId!, children);
    }
    return map;
  }, [board.data?.subtasks]);
  const questionTotals = useMemo(() => {
    const counts = new Map(questionCounts.data);
    for (const child of board.data?.subtasks ?? [])
      counts.set(
        child.parentTaskId!,
        (counts.get(child.parentTaskId!) ?? 0) +
          (questionCounts.data?.get(child.id) ?? 0),
      );
    return counts;
  }, [questionCounts.data, board.data?.subtasks]);
  // Replies and reads of another board or of a board that is gone must not touch this one.
  useEffect(() => {
    const reset = () => {
      boardSession.current++;
      cardMoves.current.clear();
      placementOverlays.current.clear();
    };
    reset();
    return reset;
  }, [projectId]);
  useEffect(() => {
    setColumns(undefined);
  }, [projectId]);
  useEffect(() => {
    if (!board.data) return;
    const provenance = readProvenance.current.get(board.data);
    // A completed read that started after a placement was pinned has confirmed that card: what it found (or its absence) replaces the
    // pin, and the move record that rollback goes back to. Nothing else may change them: the pin stays over every other publication.
    for (const [taskId, overlay] of placementOverlays.current) {
      const reads = [provenance?.all, provenance?.cards.get(taskId)].filter((read): read is ReadStart => read !== undefined && read.epoch >= overlay.epoch);
      if (reads.length === 0) continue;
      const row = board.data.tasks.find(task => task.id === taskId);
      // A card the read did not find is gone, and that also settles every move requested before the read started: a delayed reply to
      // one of them must not bring it back. (A card the read did find says nothing of such a reply: a shared read may be older than it.)
      const covered = row ? 0 : Math.max(0, ...reads.map(read => read.versions.get(taskId) ?? 0));
      const found: ConfirmedMove = row
        ? { status: row.status, version: overlay.confirmed.version, position: row.position, index: 0, row }
        : { ...overlay.confirmed, absent: true };
      overlay.confirmed = { ...found, version: Math.max(found.version, covered) };
      const moves = cardMoves.current.get(taskId);
      if (moves) moves.confirmed = { ...found, version: Math.max(moves.confirmed.version, covered) };
    }
    let next = groupColumns(board.data.tasks, statusIds);
    // Any other publication (cache, persisted rows, a page, a patch of other cards) must not undo what is known of a card, or hide it:
    // a card that is gone stays gone, else the move whose reply is pending stays where it was dropped, else the placement that was
    // confirmed (the rank a write or read reported wins over the order of the rows), else, while a card has moves in flight and a
    // publication left it out, where the server had it.
    for (const taskId of new Set([...cardMoves.current.keys(), ...placementOverlays.current.keys()])) {
      const moves = cardMoves.current.get(taskId);
      const overlay = placementOverlays.current.get(taskId);
      if ((overlay?.confirmed ?? moves?.confirmed)?.absent) next = confirmedPlacement(next, taskId, (overlay?.confirmed ?? moves?.confirmed)!);
      else if (moves?.optimistic && moves.pending.has(moves.optimistic.version)) next = restoreByNeighbors(next, taskId, moves.optimistic.placement, moves.optimistic.row);
      else if (overlay) next = confirmedPlacement(next, taskId, overlay.confirmed);
      else if (moves && !Object.values(next).some(tasks => tasks.some(task => task.id === taskId))) next = confirmedPlacement(next, taskId, moves.confirmed);
    }
    setColumns(next);
  }, [board.data, statusIds]);
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  const labelOptions = useMemo(() => labelFilterOptions([...labelsById.values()]), [labelsById]);
  const labelIds = useMemo(() => selectedLabelIds(labelOptions, filters.labelNames), [labelOptions, filters.labelNames]);
  const visibleColumns = useMemo(() => columns &&
    groupColumns(
      sortTasks([...Object.values(columns).flat(), ...(dayActive ? board.data?.subtasks ?? [] : [])]
        .filter(
          (task) =>
            (!dayActive || (!dayBlocked && transitions.ids?.has(task.id) === true)) &&
            (!filters.unansweredOnly ||
              waitingOnOwner(task, questionCounts.data?.get(task.id) ?? 0) || (subtasksByParent.get(task.id) ?? []).some(child => waitingOnOwner(child, questionCounts.data?.get(child.id) ?? 0))) &&
            (filters.type === undefined || task.type === filters.type) &&
            (filters.labelNames.length === 0 || labelIds.length > 0) &&
            matchesFilters(task, dayActive ? [] : filters.statuses, filters.priorities, labelIds),
        ).sort((a, b) => filters.unansweredOnly && sort === "manual" ? waitingOrder(a, b, questionCounts.details) : 0), filters.unansweredOnly ? sort : "manual"),
      statusIds,
    ), [columns, filters, labelIds, questionTotals, statusIds, questionCounts.details, subtasksByParent, sort, dayActive, dayBlocked, transitions.ids, board.data?.subtasks]);
  const subtaskIds = useMemo(() => new Set((board.data?.subtasks ?? []).map((task) => task.id)), [board.data?.subtasks]);
  const visibleColumnsRef = useRef(visibleColumns);
  visibleColumnsRef.current = visibleColumns;

  const [drag, setDrag] = useState<DragState | null>(null);
  const [quickAddStatus, setQuickAddStatus] = useState<TaskStatus | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const columnRefs = useRef(new Map<TaskStatus, HTMLDivElement>());
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const [expandedCards, setExpandedCards] = useState(new Set<string>());
  const setExpanded = useCallback((taskId: string, expanded: boolean) => setExpandedCards((current) => {
    if (current.has(taskId) === expanded) return current;
    const next = new Set(current);
    if (expanded) next.add(taskId); else next.delete(taskId);
    return next;
  }), []);
  const heights = useRef(new Map<string, number>());
  const [heightVersion, setHeightVersion] = useState(0);
  const [viewports, setViewports] = useState<Record<string, { top: number; height: number }>>({});
  const resizeObserver = useRef<ResizeObserver | null>(null);
  const trackCard = useCallback((taskId: string, element: HTMLDivElement | null) => {
    const previous = cardRefs.current.get(taskId);
    if (previous && previous !== element) resizeObserver.current?.unobserve(previous);
    if (element) {
      element.dataset.boardTaskId = taskId;
      cardRefs.current.set(taskId, element);
      resizeObserver.current?.observe(element);
    } else cardRefs.current.delete(taskId);
  }, []);
  useEffect(() => {
    let frame: number | null = null;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        const status = element.dataset.boardColumn;
        if (status) {
          const height = element.clientHeight || 600;
          const top = Math.floor(element.scrollTop / 64) * 64;
          setViewports((current) => current[status]?.height === height && current[status]?.top === top ? current : { ...current, [status]: { top, height } });
          continue;
        }
        const id = element.dataset.boardTaskId;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height;
        if (id && height > 0 && heights.current.get(id) !== height) {
          heights.current.set(id, height);
          changed = true;
        }
      }
      if (changed && frame === null) frame = requestAnimationFrame(() => {
        frame = null;
        setHeightVersion((value) => value + 1);
      });
    });
    resizeObserver.current = observer;
    for (const element of [...cardRefs.current.values(), ...columnRefs.current.values()]) observer.observe(element);
    return () => { observer.disconnect(); resizeObserver.current = null; if (frame !== null) cancelAnimationFrame(frame); };
  }, []);
  const layouts = useMemo(() => new Map(Object.entries(visibleColumns ?? {}).map(([status, cards]) => [
    status, cardLayout(cards.map((task) => task.id), heights.current),
  ])), [visibleColumns, heightVersion]);
  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;
  const suppressClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const findDropTarget = (
    x: number,
    y: number,
    draggedTaskId: string,
  ): { status: TaskStatus; index: number } | null => {
    const current = visibleColumnsRef.current;
    if (!current) return null;
    const boardRect = boardRef.current?.getBoundingClientRect();
    if (
      boardRect &&
      (y < boardRect.top - 24 ||
        y > boardRect.bottom + 24 ||
        x < boardRect.left ||
        x > boardRect.right)
    ) {
      return null;
    }
    for (const status of visibleBoardStatuses(current, projectRoles.canceled)) {
      const columnElement = columnRefs.current.get(status);
      if (!columnElement) continue;
      const rect = columnElement.getBoundingClientRect();
      if (x < rect.left - 6 || x > rect.right + 6) continue;
      const layout = layoutsRef.current.get(status)!;
      return { status, index: dropIndexForLayout(layout, y - rect.top - 4 + columnElement.scrollTop, draggedTaskId) };
    }
    return null;
  };

  const commitDrop = (
    taskId: string,
    toStatus: TaskStatus,
    dropIndex: number,
  ) => {
    const attempt = refusal.start();
    const current = columnsRef.current;
    const visible = visibleColumnsRef.current;
    if (!current || !visible) return;
    const version = (moveVersions.current.get(taskId) ?? 0) + 1;
    moveVersions.current.set(taskId, version);
    const boardGeneration = ++boardMoveGeneration.current;
    const session = boardSession.current;
    const source = Object.entries(current).find(([, tasks]) => tasks.some(task => task.id === taskId));
    const originalIndex = source?.[1].findIndex(task => task.id === taskId) ?? -1;
    const previousId = originalIndex > 0 ? source?.[1][originalIndex - 1]?.id : undefined;
    const nextId = originalIndex >= 0 ? source?.[1][originalIndex + 1]?.id : undefined;
    // The placement the server has stays on record until every move of the card has a reply: a reply that comes late can still report a newer one.
    let moves = cardMoves.current.get(taskId);
    if (!moves && source) {
      moves = { confirmed: { status: source[0], version: 0, index: originalIndex, previousId, nextId, row: source[1][originalIndex]! }, pending: new Set() };
      cardMoves.current.set(taskId, moves);
    }
    moves?.pending.add(version);
    const settle = (): CardMoves | undefined => {
      if (session !== boardSession.current) return undefined;
      const record = cardMoves.current.get(taskId);
      if (!record) return undefined;
      record.pending.delete(version);
      if (record.pending.size === 0) cardMoves.current.delete(taskId);
      return record;
    };
    // Reads that started before a pinned placement may still carry the older one and cannot confirm it; a placement a write reported also
    // cannot be confirmed by a shared read that was already in flight.
    const pinConfirmed = (confirmed: ConfirmedMove) => {
      placementOverlays.current.set(taskId, { confirmed, epoch: ++writeEpoch.current });
      if (confirmed.position !== undefined) invalidateTaskDatasets(true);
    };
    // Shows the card where the server has it. A placement a write reported keeps standing over later publications until a newer read confirms it.
    const showConfirmed = (record: CardMoves) => {
      const confirmed = record.confirmed;
      const newest = moveVersions.current.get(taskId);
      pinConfirmed(confirmed);
      setColumns(latest => {
        if (!latest || session !== boardSession.current || moveVersions.current.get(taskId) !== newest) return latest;
        return confirmedPlacement(latest, taskId, confirmed);
      });
    };
    const neighbors = dropNeighborsForIndex(
      visible[toStatus].map((task) => task.id),
      taskId,
      dropIndex,
      subtaskIds,
    );
    // Keep hidden cards in place when translating a filtered drop to the full column.
    const remaining = current[toStatus].filter((task) => task.id !== taskId);
    const fullIndex =
      neighbors.afterTaskId !== null
        ? remaining.findIndex((task) => task.id === neighbors.afterTaskId)
        : neighbors.beforeTaskId !== null
          ? remaining.findIndex((task) => task.id === neighbors.beforeTaskId) +
            1
          : remaining.length;
    if (moves) moves.optimistic = { version, placement: { status: toStatus, index: fullIndex, previousId: neighbors.beforeTaskId ?? undefined, nextId: neighbors.afterTaskId ?? undefined }, row: source![1][originalIndex]! };
    setColumns(applyBoardMove(current, taskId, toStatus, fullIndex));
    void rpc
      .call("boardMove", {
        taskId,
        status: toStatus,
        beforeTaskId: neighbors.beforeTaskId,
        afterTaskId: neighbors.afterTaskId,
        authorName: "You",
        reportDodRefusal: true,
      })
      .then(
        (result) => {
          const record = settle();
          const newest = moveVersions.current.get(taskId) === version;
          if (result.ok) {
            // The server's order of replies is not the order of requests: only a newer confirmation replaces the one on record.
            if (!record || version <= record.confirmed.version) return;
            record.confirmed = { status: result.task.status, version, position: result.task.position, index: fullIndex, previousId: neighbors.beforeTaskId ?? undefined, nextId: neighbors.afterTaskId ?? undefined, row: result.task };
            if (newest || [...record.pending].some(pending => pending > version)) {
              // A newer move of the card is on screen. The write is pinned when a publication could still undo it
              // (an older reply is still out) or already stands pinned, so it follows this write.
              if (record.pending.size > 0 || placementOverlays.current.has(taskId)) pinConfirmed(record.confirmed);
              return;
            }
            // Every newer move was refused before this reply: the card was put back and has to move to where this write left it.
            showConfirmed(record);
            return;
          }
          if (!newest) return;
          if (record) showConfirmed(record);
          if (boardMoveGeneration.current === boardGeneration) board.refresh();
          refusal.refuse(taskId, toStatus, result.error, attempt);
        },
        (error: unknown) => {
          const record = settle();
          if (moveVersions.current.get(taskId) !== version) return;
          // A refused move (for example a card whose plan is not approved) goes back to its column and says why.
          push(errorMessage(error));
          if (record) showConfirmed(record);
          if (boardMoveGeneration.current === boardGeneration) board.refresh();
        },
      );
  };

  const handleCardPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    task: Task,
  ) => {
    if (event.button !== 0 || dragCleanupRef.current) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const start = {
      x: event.clientX,
      y: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
    };
    let active = false;
    let lastDrag: DragState | null = null;

    let frame: number | null = null;
    let pendingPosition = { x: start.x, y: start.y };
    const updateDrag = (x: number, y: number) => {
      const target = findDropTarget(
        x,
        y,
        task.id,
      );
      const next: DragState = {
        taskId: task.id,
        x,
        y,
        offsetX: start.offsetX,
        offsetY: start.offsetY,
        width: start.width,
        overStatus: target?.status ?? null,
        dropIndex: target?.index ?? 0,
      };
      lastDrag = updateDragState(lastDrag, next, setDrag);
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (!active) {
        const distance = Math.hypot(
          moveEvent.clientX - start.x,
          moveEvent.clientY - start.y,
        );
        if (distance < DRAG_THRESHOLD_PX) return;
        active = true;
      }
      moveEvent.preventDefault();
      pendingPosition = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (frame === null) frame = requestAnimationFrame(() => {
        frame = null;
        updateDrag(pendingPosition.x, pendingPosition.y);
      });
    };
    const finish = (upEvent: PointerEvent | null) => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (!active) return;
      if (upEvent) {
        const target = findDropTarget(
          upEvent.clientX,
          upEvent.clientY,
          task.id,
        );
        if (target) commitDrop(task.id, target.status, target.index);
      }
      setDrag(null);
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    };
    const onUp = (upEvent: PointerEvent) => finish(upEvent);
    const onCancel = () => finish(null);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    dragCleanupRef.current = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  };

  // Only the chip of a card behind its lead's current one shows the queue's length: the others stay as they are when it changes.
  const queueTotalFor = ({ queue: place }: BoardCardMeta) => place && place.kind !== "start" && !isCurrent(place) ? queue.data?.length : undefined;

  const openTask = (task: Task) => {
    if (suppressClickRef.current) return;
    navigation.go({ kind: "task", taskKey: task.key });
  };

  // Cards are memoized, so their handlers keep one identity and call what the latest render defined.
  const handlers = useRef({ openTask, handleCardPointerDown });
  handlers.current = { openTask, handleCardPointerDown };
  const openCard = useCallback((task: Task) => handlers.current.openTask(task), []);
  const pressCard = useCallback((event: ReactPointerEvent<HTMLDivElement>, task: Task) => handlers.current.handleCardPointerDown(event, task), []);

  if (columns === undefined || visibleColumns === undefined) {
    if (board.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
          <p>Failed to load the board: {board.error}</p>
          <Button variant="outline" size="sm" onClick={board.refresh}>
            Retry
          </Button>
        </div>
      );
    }
    return <BoardSkeleton />;
  }

  const ghostTask = drag
    ? Object.values(columns)
        .flat()
        .find((task) => task.id === drag.taskId)
    : undefined;

  const renderColumn = (status: TaskStatus) => {
    const cards = visibleColumns[status];
    const isDragOver = drag !== null && drag.overStatus === status;
    const remaining = drag
      ? cards.filter((task) => task.id !== drag.taskId)
      : cards;
    const indicatorBeforeTaskId = isDragOver
      ? (remaining[drag.dropIndex]?.id ?? null)
      : undefined;
    const layout = layouts.get(status)!;
    const viewport = viewports[status];
    const range = cardWindow(layout, viewport?.top ?? 0, viewport?.height ?? 600);
    const children: ReactNode[] = [];
    if (range.before) children.push(<div key="window-before" aria-hidden style={{ height: range.before, flexShrink: 0 }} />);
    for (const task of cards.slice(range.start, range.end)) {
      children.push(
        <TaskCard
          key={task.id}
          task={task}
          queueTotal={queueTotalFor(metaByTaskId.get(task.id) ?? EMPTY_META)}
          highlighted={highlightKeys?.has(task.key) ?? false}
          expanded={expandedCards.has(task.id)}
          onExpandedChange={setExpanded}
          statusLabel={statusLabel}
          labelsById={labelsById}
          meta={metaByTaskId.get(task.id) ?? EMPTY_META}
          prSummary={prSummaries.data?.get(task.id)}
          unansweredQuestions={questionTotals.get(task.id)}
          subtasks={dayActive ? undefined : subtasksByParent.get(task.id)}
          questionKinds={questionCounts.details}
          questionCounts={questionCounts.data}
          questionDetails={questionCounts.details}
          unansweredOnly={filters.unansweredOnly}
          onOpenSubtask={openCard}
          dragging={drag?.taskId === task.id}
          onElement={trackCard}
          onPointerDown={task.parentTaskId === null ? pressCard : undefined}
          onClick={openCard}
        />,
      );
    }
    if (range.after) children.push(<div key="window-after" aria-hidden style={{ height: range.after, flexShrink: 0 }} />);

    return (
      <div
        key={status}
        className="flex max-h-full min-w-[230px] flex-1 basis-[230px] flex-col"
      >
        <div className="flex items-center gap-1.5 px-1 pb-2 text-sm font-semibold">
          <StatusIcon projectId={projectId} status={status} />
          <span>{statusLabel(status)}</span>
          <span className="font-normal text-muted-foreground">
            {cards.length}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto size-6 text-muted-foreground"
            aria-label={`New ${statusLabel(status)} task`}
            onClick={() => setQuickAddStatus(status)}
          >
            <Icon name="Plus" className="size-3.5" />
          </Button>
        </div>
        <div
          ref={(element) => {
            const previous = columnRefs.current.get(status);
            if (previous && previous !== element) resizeObserver.current?.unobserve(previous);
            if (element) { columnRefs.current.set(status, element); resizeObserver.current?.observe(element); }
            else columnRefs.current.delete(status);
          }}
          data-board-column={status}
          onScroll={(event) => {
            const top = Math.floor(event.currentTarget.scrollTop / 64) * 64;
            const height = event.currentTarget.clientHeight || 600;
            setViewports((current) => current[status]?.top === top && current[status]?.height === height ? current : { ...current, [status]: { top, height } });
          }}
          className={cn(
            "flex min-h-16 flex-col gap-2 overflow-y-auto rounded-lg p-1",
            isDragOver &&
              "bg-surface-selected outline-2 outline-dashed outline-input",
          )}
        >
          <div className="relative flex shrink-0 flex-col gap-2">
            {children}
            {isDragOver ? <div className="pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-primary" style={{ top: indicatorBeforeTaskId ? layout.offsets[cards.findIndex((task) => task.id === indicatorBeforeTaskId)] : layout.total }} /> : null}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {refusal.view}
      <ListFilterBar
        projectId={projectId}
        filters={filters}
        onChange={changeFilters}
        labelOptions={labelOptions}
        taskCount={dayBlocked ? undefined : Object.values(visibleColumns).reduce(
          (count, tasks) => count + tasks.length,
          0,
        )}
      />
      {transitions.error !== null ? <p role="alert" className="px-4 pt-1 text-xs text-destructive">Couldn't load status changes. <Button size="sm" variant="ghost" onClick={() => void transitions.refresh()}>Retry</Button></p> : null}
      {dayBlocked && transitions.error === null && board.error === null ? <p role="status" className="px-4 pt-1 text-xs text-muted-foreground">Loading the cards of the day…</p> : null}
      {board.error ? <p role="alert" className="px-4 pt-1 text-xs text-destructive">Couldn't finish updating the board. <Button size="sm" variant="ghost" onClick={board.refresh}>Retry</Button></p> : null}
      {filters.unansweredOnly && questionCounts.error ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          Couldn't load question counts.{" "}
          <Button size="sm" variant="ghost" onClick={questionCounts.refresh}>
            Retry questions
          </Button>
        </p>
      ) : null}
      <div
        ref={boardRef}
        className={cn(
          "flex min-h-0 flex-1 items-start gap-3 overflow-x-auto p-4",
          drag !== null && "cursor-grabbing",
        )}
      >
        {visibleBoardStatuses(visibleColumns, projectRoles.canceled).map(renderColumn)}
        {drag && ghostTask ? (
          <div
            className="pointer-events-none fixed z-50"
            style={{
              left: drag.x - drag.offsetX,
              top: drag.y - drag.offsetY,
              width: drag.width,
            }}
          >
            <TaskCard
              task={ghostTask}
              queueTotal={queueTotalFor(metaByTaskId.get(ghostTask.id) ?? EMPTY_META)}
              labelsById={labelsById}
              meta={metaByTaskId.get(ghostTask.id) ?? EMPTY_META}
              unansweredQuestions={questionTotals.get(ghostTask.id)}
              questionKinds={questionCounts.details}
              ghost
            />
          </div>
        ) : null}
        <DetailToasts toasts={toasts} onDismiss={dismiss} />
        <NewTaskDialog
          open={quickAddStatus !== null}
          onOpenChange={(open) => {
            if (!open) setQuickAddStatus(null);
          }}
          projectId={projectId}
          defaultStatus={quickAddStatus ?? undefined}
        />
      </div>
    </div>
  );
}
