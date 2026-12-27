import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent, type Modifier } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useRealtime, useSdk } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { errorMessage } from "../../shared/errors";
import { isWaiting, readyPlace } from "../../shared/queue-place";
import { useTasksQuery, useTasksRpc } from "../../shell/data";
import { useTaskStatuses } from "../../shell/task-statuses";
import { LEAVE_QUEUE_TIP, LeaveQueueIcon } from "../leave-queue-icon";
import { useThreadName } from "../queue-chip";
import { queueReason, ReasonIcon } from "../queue-reason";
import { StatusIcon } from "../status-icon";
import { changeTime, type LimitData } from "./limit";
import { CardTitle, LINE, Note, ROW, Section, Status, Tag } from "./row";

type QueueList = readonly { taskId: string; position: number }[];

/** The queue as the server orders it once it takes this move (`queueMove` puts the card at that project-wide rank). */
function moved<T extends { taskId: string; position: number }>(entries: readonly T[], move: { taskId: string; position: number }): readonly T[] {
  const card = entries.find((entry) => entry.taskId === move.taskId);
  if (!card) return entries;
  const order = entries.filter((entry) => entry !== card);
  order.splice(move.position - 1, 0, card);
  return order.map((entry, index) => ({ ...entry, position: index + 1 }));
}

/** The project's returning cards and queue, with the moves and removals the window makes. `content` is the window, for the focus. */
export function useProjectQueue(projectId: string, content: RefObject<HTMLDivElement | null>) {
  const sdk = useSdk();
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("projectQueueList", { projectId }), ["tasks:changed", "projects:changed"], [projectId]);
  const [threadRevision, setThreadRevision] = useState(0);
  useRealtime("threads:changed", () => setThreadRevision((value) => value + 1));
  const [working, setWorking] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  // A move shows at once and stays until a read that follows the server's answer, so the dropped order never snaps back.
  const [pending, setPending] = useState<{ taskId: string; position: number; confirmedOn?: unknown } | null>(null);
  const listed = query.data?.entries;
  const latest = useRef(listed);
  latest.current = listed;
  // Moving rows in the DOM drops focus: the node a keyboard move started from takes it back.
  const moveFocus = useRef<string | null>(null);
  // Where focus goes after a removal, consumed only by data that already shows it (a stale read can land first).
  const focusTarget = useRef<{ taskId: string | null; settled: (entries: QueueList) => boolean } | null>(null);
  const entries = pending ? moved(listed ?? [], pending) : listed ?? [];
  useEffect(() => {
    if (pending && "confirmedOn" in pending && listed !== pending.confirmedOn) setPending(null);
  }, [pending, listed]);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    content.current?.querySelector<HTMLElement>(moveFocus.current)?.focus();
    moveFocus.current = null;
  }, [pending, content]);
  const ids = [...new Set(entries.flatMap((entry) => (entry.threadId ? [entry.threadId] : [])))].join("\0");
  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    const threadIds = ids.split("\0");
    void sdk.threads.list({ threadIds, limit: threadIds.length, includeHidden: true }).then((threads) => {
      if (!cancelled) setWorking(Object.fromEntries(threads.map((thread) => [thread.id, thread.status === "active" && thread.runtime.displayStatus === "active"])));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [sdk, ids, threadRevision]);
  useEffect(() => {
    const target = focusTarget.current;
    if (!target || !listed || !target.settled(listed)) return;
    focusTarget.current = null;
    if (target.taskId) content.current?.querySelector<HTMLElement>(`[data-queue-card="${target.taskId}"]`)?.focus();
  }, [listed, content]);

  const returning = query.data?.returning ?? [];
  // A card that is queued and back from a pause is shown once, among the returning ones.
  const back = new Set(returning.map((card) => card.taskId));
  const queued = entries.filter((entry) => !back.has(entry.taskId));
  const ready = queued.filter((entry) => !isWaiting(entry));
  const waiting = queued.filter(isWaiting);
  const next = returning.find((card) => card.next) ?? queued.find((entry) => entry.next);

  /** One move at a time. `focus` selects the node a keyboard move came from. */
  const move = async (taskId: string, position: number, focus?: string) => {
    if (pending) return;
    setError(null);
    moveFocus.current = focus ?? null;
    setPending({ taskId, position });
    try {
      await rpc.call("queueMove", { taskId, position, actor: "owner" });
      setPending((current) => current && { ...current, confirmedOn: latest.current });
      await query.refresh();
    } catch (cause) {
      if (focus && document.activeElement === content.current?.querySelector(focus)) moveFocus.current = focus;
      setPending(null);
      setError(errorMessage(cause));
    }
  };
  const remove = async (taskId: string, focus?: { taskId: string | null; settled: (entries: QueueList) => boolean }) => {
    setError(null);
    try {
      await rpc.call("queueRemove", { taskId, actor: "owner" });
      if (focus) focusTarget.current = focus;
      await query.refresh();
    } catch (cause) { focusTarget.current = null; setError(errorMessage(cause)); }
  };
  return { query, entries, returning, ready, waiting, next, working, pending, move, remove, error };
}

export type ProjectQueueView = ReturnType<typeof useProjectQueue>;

// As in Agent Hub's message queue: a dragged row moves only up and down and stays inside the visible list, or it would add a scroll that is not there.
const keepInList: Modifier = ({ transform, draggingNodeRect, scrollableAncestorRects }) => {
  const box = scrollableAncestorRects[0];
  if (!draggingNodeRect || !box) return { ...transform, x: 0 };
  return { ...transform, x: 0, y: Math.min(Math.max(transform.y, box.top - draggingNodeRect.top), box.bottom - draggingNodeRect.bottom) };
};

// The queue's rows keep a column for the remove button whether it shows or not, so hovering moves nothing. Only a ready row has a number.
const READY_COLUMNS = "grid-cols-[20px_minmax(0,1fr)_auto_20px]";
const PLAIN_COLUMNS = "grid-cols-[minmax(0,1fr)_auto_20px]";

type Handle = { ref: (node: HTMLElement | null) => void; props: Record<string, unknown> };

/** A ready row under @dnd-kit sortable: it follows the pointer and the other rows slide apart. */
function SortableRow({ id, disabled, children }: { id: string; disabled: boolean; children: (handle: Handle) => ReactNode }) {
  const { attributes, listeners, isDragging, setActivatorNodeRef, setNodeRef, transform, transition } = useSortable({ id, disabled });
  return <div ref={setNodeRef} data-row style={{ transform: CSS.Translate.toString(transform), transition }} data-dragging={isDragging || undefined} className={cn(ROW, READY_COLUMNS, isDragging && "z-20 rounded-md bg-popover shadow-md ring-1 ring-border")}>{children({ ref: setActivatorNodeRef, props: { ...attributes, ...listeners } })}</div>;
}

function RemoveButton({ cardKey, onClick }: { cardKey: string; onClick: () => void }) {
  return <button type="button" tabIndex={-1} title={LEAVE_QUEUE_TIP} aria-label={`Take ${cardKey} out of the queue`} onClick={onClick}
    className="invisible col-start-[-2] row-span-2 row-start-1 grid size-5 cursor-pointer place-items-center self-center text-muted-foreground group-focus-within/row:visible group-hover/row:visible [@media(hover:none)]:visible"><LeaveQueueIcon /></button>;
}

const RETURN_TEXT = { pause_ended: "Pause ended at", resume_requested: "Resume requested at", background_ended: "Background run ended at", event: "The awaited event happened at" } as const;

/** Returning, Ready to start and Waiting, in the order places are given. */
export function QueueSections({ projectId, queue, startCap, onOpenCard }: { projectId: string; queue: ProjectQueueView; startCap: LimitData["startCap"] | undefined; onOpenCard: (key: string) => void }) {
  const statuses = useTaskStatuses(projectId);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const { query, entries, returning, ready, waiting, working, pending, move, remove } = queue;
  if (query.data === undefined) return query.error ? null : <Section title="Queue" count=""><p role="status" className="px-3 pb-1.5 text-muted-foreground">Loading queue…</p></Section>;

  const drop = ({ active, over }: DragEndEvent) => {
    const target = ready.find((entry) => entry.taskId === over?.id);
    if (target && target.taskId !== active.id) void move(String(active.id), target.position);
  };
  const renderRow = (entry: (typeof ready)[number], index: number, rows: typeof ready, isReady: boolean, handle?: Handle) => {
    // The next card to get a place and a card the started cap holds say so at any rank.
    const showReason = !isReady || entry.next || entry.waiting?.cap || (entry.waiting?.reason !== "behind_head" && (index === 0 || entry.waiting?.reason === "auto_refused" || entry.waiting?.reason === "auto_retry_wait"));
    const reason = showReason && entry.waiting ? queueReason(entry.waiting) : null;
    const takes = isReady ? "" : ` · Takes place ${readyPlace(entries, entry.taskId)!.place} when free`;
    const tone = reason?.kind === "bad" ? "text-destructive" : reason?.kind === "ask" || (reason && entry.waiting?.cap) ? "text-warning" : "text-muted-foreground";
    const cardFocus = `[data-queue-card="${entry.taskId}"]`, handleFocus = `[data-handle="${entry.taskId}"]`;
    const neighbour = (event: KeyboardEvent) => rows[index + (event.key === "ArrowUp" ? -1 : 1)];
    const step = (event: KeyboardEvent, key: string, selector: string) => {
      if (event.key !== key) return;
      event.preventDefault();
      event.currentTarget.closest("[data-row]")?.querySelector<HTMLElement>(selector)?.focus();
    };
    return <>
      {isReady ? (
        <span className="relative col-start-1 grid h-5 place-items-center tabular-nums text-muted-foreground">
          <span className={cn(handle && "group-focus-within/row:opacity-0 group-hover/row:opacity-0 [@media(hover:none)]:opacity-0")}>{index + 1}</span>
          {handle ? <button type="button" ref={handle.ref} {...handle.props} data-handle={entry.taskId} aria-label={`Reorder ${entry.key}`} title="Drag to reorder" data-vaul-no-drag=""
            className="absolute inset-0 grid cursor-grab touch-none place-items-center rounded-md opacity-0 before:absolute before:-inset-1 focus-visible:outline focus-visible:outline-ring active:cursor-grabbing group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
            onKeyDown={(event) => {
              step(event, "ArrowRight", "[data-card]");
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault(); event.stopPropagation();
              const other = neighbour(event);
              if (other) void move(entry.taskId, other.position, handleFocus);
            }}><Icon name="DragDropVertical" aria-hidden className="size-3.5" /></button> : null}
        </span>
      ) : null}
      <CardTitle className={isReady ? undefined : "col-start-1"} fastTrack={entry.fastTrack} cardKey={entry.key} title={entry.title} onOpen={() => onOpenCard(entry.key)} data-queue-card={entry.taskId}
        aria-keyshortcuts={`${handle ? "ArrowLeft " : ""}${isReady ? "Alt+ArrowUp Alt+ArrowDown Delete" : "Delete"}`}
        onKeyDown={(event) => {
          if (handle) step(event, "ArrowLeft", "[data-handle]");
          const moves = isReady && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
          const removes = event.key === "Delete" || event.key === "Backspace";
          if (!moves && !removes) return;
          event.preventDefault(); event.stopPropagation();
          if (moves) { const other = neighbour(event); if (other) void move(entry.taskId, other.position, cardFocus); }
          else void remove(entry.taskId, { taskId: (rows[index + 1] ?? rows[index - 1])?.taskId ?? null, settled: (list) => !list.some((item) => item.taskId === entry.taskId) });
        }} />
      <Status className={isReady ? undefined : "col-start-2"}>{entry.urgent ? <Tag kind="Urgent" /> : null}{entry.next ? <Tag kind="Next" /> : null}</Status>
      <RemoveButton cardKey={entry.key} onClick={() => void remove(entry.taskId)} />
      {entry.threadId || reason ? (
        <div className={cn(LINE, !isReady && "col-start-1", tone)}>
          {reason ? <ReasonIcon kind={reason.kind} /> : null}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5">
            {entry.threadId ? <LeadName threadId={entry.threadId} working={working[entry.threadId]} /> : null}
            {reason && entry.waiting?.blockers?.length ? <><span>Blocked by</span>{entry.waiting.blockers.map((blocker, at, all) => <span key={blocker.key} className="inline-flex min-w-0 items-center gap-1"><StatusIcon projectId={projectId} status={blocker.status} /><span>{blocker.key} · {statuses.label(blocker.status)}{at === all.length - 1 ? takes : ""}</span></span>)}</> : reason ? <span className="min-w-0 [overflow-wrap:anywhere]">{reason.text}{takes}</span> : null}
          </div>
        </div>
      ) : null}
    </>;
  };

  const full = startCap && startCap.cap !== null && startCap.started >= startCap.cap ? startCap : null;
  return <>
    {returning.length ? (
      <Section title="Returning" count={returning.length}>
        {returning.map((card) => (
          <div key={card.taskId} data-row className={cn(ROW, PLAIN_COLUMNS)}>
            <CardTitle className="col-start-1" fastTrack={card.fastTrack} cardKey={card.key} title={card.title} onOpen={() => onOpenCard(card.key)} />
            <Status className="col-start-2">{card.urgent ? <Tag kind="Urgent" /> : null}{card.next ? <Tag kind="Next" /> : null}</Status>
            {entries.some((entry) => entry.taskId === card.taskId) ? <RemoveButton cardKey={card.key} onClick={() => void remove(card.taskId)} /> : null}
            <div className={cn(LINE, "col-start-1")}>{RETURN_TEXT[card.cause]} {changeTime(card.at)}</div>
          </div>
        ))}
      </Section>
    ) : null}
    {ready.length || waiting.length ? <>
      <Section title="Ready to start" count={ready.length}>
        {full ? <Note warn>{full.started} of {full.cap} started (2× limit): new starts wait until a card finishes; urgent still starts.</Note> : null}
        {!ready.length ? <Note>Every card waits for something. A free place stays empty until one of them is free.</Note> : null}
        {ready.length > 1 ? (
          <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[keepInList]} onDragEnd={drop} accessibility={{ screenReaderInstructions: { draggable: "Press the up or down arrow to move this card." } }}>
            <SortableContext items={ready.map((entry) => entry.taskId)} strategy={verticalListSortingStrategy}>
              <div>{ready.map((entry, index) => <SortableRow key={entry.taskId} id={entry.taskId} disabled={pending !== null}>{(handle) => renderRow(entry, index, ready, true, handle)}</SortableRow>)}</div>
            </SortableContext>
          </DndContext>
        ) : ready.map((entry, index) => <div key={entry.taskId} data-row className={cn(ROW, READY_COLUMNS)}>{renderRow(entry, index, ready, true)}</div>)}
      </Section>
      <Section title="Waiting" count={waiting.length}>
        {waiting.map((entry, index) => <div key={entry.taskId} data-row className={cn(ROW, PLAIN_COLUMNS)}>{renderRow(entry, index, waiting, false)}</div>)}
      </Section>
    </> : (
      <Section title="Queue" count={0}><Note>Queue is empty</Note></Section>
    )}
  </>;
}

function LeadName({ threadId, working }: { threadId: string; working?: boolean | undefined }) {
  const name = useThreadName(threadId);
  return <span className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">{name} · {working ? "working" : "idle"}</span>;
}
