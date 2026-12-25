import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent, type Modifier } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useRealtime, useSdk } from "@get-bb/plugin-sdk/app";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTasksQuery, useTasksRpc } from "../shell/data";
import { useTasksNavigation } from "../shell/routes";
import { useThreadName } from "./queue-chip";
import { errorMessage } from "../shared/errors";
import { canTakePlace, isWaiting, readyPlace } from "../shared/queue-place";
import { useTaskStatuses } from "../shell/task-statuses";
import { StatusIcon } from "./status-icon";

type QueueList = readonly { taskId: string; position: number }[];

function reasonText(waiting: { reason: string; detail: string; cap?: boolean | undefined }, next: boolean): string {
  const detail = waiting.detail.replace(/^not started automatically: /, "");
  if (/the card waits for (an owner |a )?decision/.test(detail)) return "Waits for your answer";
  if (waiting.reason === "project_limit" && waiting.cap) return `Waits for a card to finish: ${detail.replace(/^project started-card cap: /, "")}`;
  if (waiting.reason === "project_limit") return `${next ? "Next. " : ""}Waits for a free place: ${detail.replace(/^project active-card limit: /, "").replace(" slots in use", " taken")}`;
  return detail;
}

/** The queue as the server orders it once it takes this move (`queueMove` puts the card at that project-wide rank). */
function moved<T extends { taskId: string; position: number }>(entries: readonly T[], move: { taskId: string; position: number }): readonly T[] {
  const card = entries.find((entry) => entry.taskId === move.taskId);
  if (!card) return entries;
  const order = entries.filter((entry) => entry !== card);
  order.splice(move.position - 1, 0, card);
  return order.map((entry, index) => ({ ...entry, position: index + 1 }));
}

// As in Agent Hub's message queue: a dragged row moves only up and down and stays inside the visible list, or it would add a scroll that is not there.
const keepInList: Modifier = ({ transform, draggingNodeRect, scrollableAncestorRects }) => {
  const box = scrollableAncestorRects[0];
  if (!draggingNodeRect || !box) return { ...transform, x: 0 };
  return { ...transform, x: 0, y: Math.min(Math.max(transform.y, box.top - draggingNodeRect.top), box.bottom - draggingNodeRect.bottom) };
};

type Handle = { ref: (node: HTMLElement | null) => void; props: Record<string, unknown> };

/** A ready row under @dnd-kit sortable: it follows the pointer and the other rows slide apart. */
function SortableRow({ id, disabled, children }: { id: string; disabled: boolean; children: (handle: Handle) => ReactNode }) {
  const { attributes, listeners, isDragging, setActivatorNodeRef, setNodeRef, transform, transition } = useSortable({ id, disabled });
  return <div ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} data-dragging={isDragging || undefined} className={`group/queue-row relative flex items-start gap-2 py-1 ${isDragging ? "z-20 rounded-md bg-popover shadow-md ring-1 ring-border" : ""}`}>{children({ ref: setActivatorNodeRef, props: { ...attributes, ...listeners } })}</div>;
}

/** Show ready and waiting cards in their project queue order. */
export function QueueMenu({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  const statuses = useTaskStatuses(projectId);
  const query = useTasksQuery(async (client) => (await client.call("projectQueueList", { projectId })).entries, ["tasks:changed"], [projectId]);
  const [threadRevision, setThreadRevision] = useState(0);
  useRealtime("threads:changed", () => setThreadRevision((value) => value + 1));
  const [states, setStates] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  // A move shows at once and stays until a read that follows the server's answer, so the dropped order never snaps back.
  const [pending, setPending] = useState<{ taskId: string; position: number; confirmedOn?: unknown } | null>(null);
  const latest = useRef(query.data);
  latest.current = query.data;
  // Moving rows in the DOM drops focus: the node a keyboard move started from takes it back.
  const moveFocus = useRef<string | null>(null);
  // Where focus goes after a removal, consumed only by data that already shows it (a stale read can land first).
  const focusTarget = useRef<{ taskId: string | null; settled: (entries: QueueList) => boolean } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [boundary, setBoundary] = useState<Element>();
  const contentRef = useRef<HTMLDivElement>(null);
  const entries = pending ? moved(query.data ?? [], pending) : query.data ?? [];
  useEffect(() => {
    if (pending && "confirmedOn" in pending && query.data !== pending.confirmedOn) setPending(null);
  }, [pending, query.data]);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    contentRef.current?.querySelector<HTMLElement>(moveFocus.current)?.focus();
    moveFocus.current = null;
  }, [pending]);
  const ids = [...new Set(entries.flatMap((entry) => (entry.threadId ? [entry.threadId] : [])))].join("\0");
  useEffect(() => {
    if (!ids) return;
    let cancelled = false;
    const threadIds = ids.split("\0");
    void sdk.threads.list({ threadIds, limit: threadIds.length, includeHidden: true }).then((threads) => {
      if (!cancelled) setStates(Object.fromEntries(threads.map((thread) => [thread.id, thread.status === "active" && thread.runtime.displayStatus === "active"])));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [sdk, ids, threadRevision]);
  useEffect(() => {
    const target = focusTarget.current;
    if (!target || !query.data || !target.settled(query.data)) return;
    focusTarget.current = null;
    if (target.taskId) Array.from(contentRef.current?.querySelectorAll<HTMLElement>("[data-task-id]") ?? []).find((node) => node.dataset.taskId === target.taskId)?.focus();
  }, [query.data]);
  const queueStatus = query.error ? "Unavailable" : query.data === undefined ? "Loading…" : "Empty";
  const ready = entries.filter((entry) => !isWaiting(entry));
  const waiting = entries.filter(isWaiting);
  // The card that takes the next free place need not be the first by rank, and there may be none.
  const first = ready.find((entry) => entry.next) ?? ready.find(canTakePlace);
  const others = Math.max(0, entries.length - 1);
  const act = async (action: () => Promise<unknown>, focus?: { taskId: string | null; settled: (entries: QueueList) => boolean }) => {
    setError(null);
    try { await action(); if (focus) focusTarget.current = focus; await query.refresh(); } catch (cause) { focusTarget.current = null; setError(errorMessage(cause)); }
  };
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
      if (focus && document.activeElement === contentRef.current?.querySelector(focus)) moveFocus.current = focus;
      setPending(null);
      setError(errorMessage(cause));
    }
  };
  const remove = (taskId: string) => () => rpc.call("queueRemove", { taskId, actor: "owner" });
  const arrowTarget = (event: KeyboardEvent, index: number) => ready[index + (event.key === "ArrowUp" ? -1 : 1)];
  const drop = ({ active, over }: DragEndEvent) => {
    const target = ready.find((entry) => entry.taskId === over?.id);
    if (target && target.taskId !== active.id) void move(String(active.id), target.position);
  };
  const renderRow = (entry: (typeof entries)[number], index: number, rows: typeof entries, isReady: boolean, handle?: Handle) => {
    // The next card to get a place and a card the started cap holds say so at any rank.
    const showReason = !isReady || entry.next || entry.waiting?.cap || (entry.waiting?.reason !== "behind_head" && (index === 0 || entry.waiting?.reason === "auto_refused" || entry.waiting?.reason === "auto_retry_wait"));
    const itemFocus = `[data-task-id="${entry.taskId}"]`, handleFocus = `[data-handle="${entry.taskId}"]`;
    const takes = isReady ? "" : ` · Takes place ${readyPlace(entries, entry.taskId)!.place} when free`;
    // The desktop menu cancels Tab and Up/Down walk the cards, so Left and Right step between a card and its handle.
    const step = (event: KeyboardEvent, key: string, selector: string) => {
      if (event.key !== key) return;
      event.preventDefault();
      event.currentTarget.parentElement?.querySelector<HTMLElement>(selector)?.focus();
    };
    return <>
      {handle ? <button type="button" ref={handle.ref} {...handle.props} data-handle={entry.taskId} aria-label={`Reorder ${entry.key}`} className="relative inline-flex size-7 shrink-0 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground before:absolute before:-inset-1 hover:bg-state-hover hover:text-foreground focus-visible:bg-state-hover active:cursor-grabbing" data-vaul-no-drag="" onKeyDown={(event) => {
        step(event, "ArrowRight", "[data-task-id]");
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault(); event.stopPropagation();
        const other = arrowTarget(event, index);
        if (other) void move(entry.taskId, other.position, handleFocus);
      }}><Icon name="DragDropVertical" aria-hidden className="size-3.5 opacity-60 group-hover/queue-row:opacity-100" /></button> : null}
      {isReady ? <span className="flex min-w-4 shrink-0 items-center justify-end pt-1.5 tabular-nums text-muted-foreground">{index + 1}</span> : null}
      <DropdownMenuItem data-task-id={entry.taskId} aria-keyshortcuts={`${handle ? "ArrowLeft " : ""}${isReady ? "Alt+ArrowUp Alt+ArrowDown Delete" : "Delete"}`} className="min-w-0 flex-1 whitespace-normal text-left max-md:hover:bg-state-hover" onSelect={() => navigation.go({ kind: "task", taskKey: entry.key })} onKeyDown={(event) => {
        if (handle) step(event, "ArrowLeft", "[data-handle]");
        const moves = isReady && event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
        const removes = event.key === "Delete" || event.key === "Backspace";
        if (!moves && !removes) return;
        event.preventDefault(); event.stopPropagation();
        if (moves) { const other = arrowTarget(event, index); if (other) void move(entry.taskId, other.position, itemFocus); }
        else void act(remove(entry.taskId), { taskId: (rows[index + 1] ?? rows[index - 1])?.taskId ?? null, settled: (list) => !list.some((item) => item.taskId === entry.taskId) });
      }}>
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <div>{entry.key} · {entry.title}{entry.urgent ? <span className="ml-1.5 inline-block rounded border border-destructive px-1 text-[11px] font-medium text-destructive">Urgent</span> : null}</div>
          {entry.threadId || (showReason && entry.waiting) ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            {entry.threadId ? <LeadName threadId={entry.threadId} working={states[entry.threadId]} /> : null}
            {showReason && entry.waiting?.blockers?.length ? <><span>Blocked by</span>{entry.waiting.blockers.map((blocker, at, all) => <span key={blocker.key} className="inline-flex min-w-0 items-center gap-1"><StatusIcon projectId={projectId} status={blocker.status} /><span>{blocker.key} · {statuses.label(blocker.status)}{at === all.length - 1 ? takes : ""}</span></span>)}</> : showReason && entry.waiting ? <span className={entry.waiting.cap ? "min-w-0 text-warning" : "min-w-0"}>{reasonText(entry.waiting, isReady && Boolean(entry.next))}{takes}</span> : null}
          </div> : null}
        </div>
      </DropdownMenuItem>
      <button type="button" tabIndex={-1} className="grid size-6 shrink-0 place-items-center" aria-label={`Remove ${entry.key} from the queue`} onClick={() => void act(remove(entry.taskId))}><Icon name="Trash2" className="size-3.5" /></button>
    </>;
  };
  return <DropdownMenu onOpenChange={(open) => { if (open) {
    setBoundary(triggerRef.current?.closest("[data-dialog-scope]") ?? undefined);
    void query.refresh();
  } }}>
    {/* Shares the room the project name leaves with the manager control, as that control does, so the name is never cut. */}
    <span className="-my-0.5 ml-2 flex h-7 min-w-16 grow basis-0 max-w-max flex-row-reverse flex-wrap items-center justify-end gap-1.5 overflow-y-clip py-0.5 @[0px]:min-w-14 @[480px]:min-w-16">
      <span className="flex min-w-14 max-w-max grow basis-14"><DropdownMenuTrigger asChild><Button ref={triggerRef} type="button" size="sm" variant="outline" className="h-6 min-w-0 max-w-56 grow gap-1.5 overflow-hidden rounded-md px-2 text-xs font-normal shadow-none" aria-label={first ? `Queue: next ${first.key} ${first.title}${others ? `, ${others} more cards` : ""}` : query.data && !query.error && entries.length ? `Queue: nothing to start, ${entries.length} waiting` : `Queue: ${queueStatus.toLowerCase()}`}>
        <span className="min-w-0 truncate">{first ? `${first.key} · ${first.title}` : query.data && !query.error && entries.length ? "Nothing to start" : queueStatus}{!first && query.data && !query.error && entries.length ? <span className="text-muted-foreground"> {entries.length} waiting</span> : null}</span>{first && others ? <span className="shrink-0 text-muted-foreground">+{others}</span> : null}<Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
      </Button></DropdownMenuTrigger></span>
      {/* After the button, so that with no room for all of it the label wraps below and is clipped, as the manager's does. */}
      <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground @[0px]:hidden @[480px]:inline">Queue</span>
    </span>
    <DropdownMenuContent ref={contentRef} align="start" collisionBoundary={boundary} collisionPadding={8} mobileTitle="Queue" className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height,24rem))] w-max min-w-0 max-w-[min(48rem,var(--radix-dropdown-menu-content-available-width,100%))] overflow-x-hidden overflow-y-auto p-2">
      {query.error ? <p role="alert" className="text-destructive">{query.error}</p> : null}
      {query.data === undefined && !query.error ? <p role="status" className="px-2 py-1 text-sm text-muted-foreground">Loading queue…</p> : null}
      {query.data && !query.error && !entries.length ? <p className="px-2 py-1 text-sm text-muted-foreground">Queue is empty</p> : null}
      {query.data && !query.error && entries.length ? ([{ title: "Ready to start", rows: ready }, { title: "Waiting", rows: waiting }] as const).map(({ title, rows }) => <section key={title} aria-label={title} className="mb-2 border-b border-border pb-2 text-xs last:border-0">
        <div className="flex flex-wrap items-baseline gap-2 px-2 py-2"><strong className="text-sm">{title}</strong><span className="text-muted-foreground">{rows.length}</span></div>
        {title === "Ready to start" && !rows.length ? <p className="px-2 pb-2 text-sm text-muted-foreground">Every card waits for something. A free place stays empty until one of them is free.</p> : null}
        {title === "Ready to start" && rows.length > 1
          ? <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[keepInList]} onDragEnd={drop} accessibility={{ screenReaderInstructions: { draggable: "Press the up or down arrow to move this card." } }}>
              <SortableContext items={rows.map((entry) => entry.taskId)} strategy={verticalListSortingStrategy}>
                <div>{rows.map((entry, index) => <SortableRow key={entry.taskId} id={entry.taskId} disabled={pending !== null}>{(handle) => renderRow(entry, index, rows, true, handle)}</SortableRow>)}</div>
              </SortableContext>
            </DndContext>
          : rows.map((entry, index) => <div key={entry.taskId} className="relative flex items-start gap-2 py-1">{renderRow(entry, index, rows, title === "Ready to start")}</div>)}
      </section>) : null}
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}
function LeadName({ threadId, working }: { threadId: string; working?: boolean | undefined }) {
  const name = useThreadName(threadId);
  return <span className="min-w-0 font-medium">{name} · {working ? "working" : "idle"}</span>;
}
