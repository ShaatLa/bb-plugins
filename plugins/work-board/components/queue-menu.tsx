import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useRealtime, useSdk } from "@get-bb/plugin-sdk/app";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTasksQuery, useTasksRpc } from "../shell/data";
import { useTasksNavigation } from "../shell/routes";
import { useThreadName } from "./queue-chip";
import { errorMessage } from "../shared/errors";
import { useTaskStatuses } from "../shell/task-statuses";
import { StatusIcon } from "./status-icon";

type QueueList = readonly { entries: readonly { taskId: string; position: number }[] }[];

export function QueueMenu({ projectId }: { projectId: string }) {
  const sdk = useSdk();
  const rpc = useTasksRpc();
  const navigation = useTasksNavigation();
  const statuses = useTaskStatuses(projectId);
  const query = useTasksQuery(async (client) => (await client.call("queueList", { projectId })).queues, ["tasks:changed"], [projectId]);
  const [threadRevision, setThreadRevision] = useState(0);
  useRealtime("threads:changed", () => setThreadRevision((value) => value + 1));
  const [states, setStates] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<{ threadId: string; message: string } | null>(null);
  const [drag, setDrag] = useState<{ threadId: string; taskId: string; position: number } | null>(null);
  const [over, setOver] = useState<{ taskId: string; edge: "top" | "bottom" } | null>(null);
  // Where focus goes after a keyboard change, consumed only by data that already shows the change (a stale read can land first).
  const focusTarget = useRef<{ taskId: string | null; settled: (queues: QueueList) => boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [boundary, setBoundary] = useState<Element>();
  const contentRef = useRef<HTMLDivElement>(null);
  const queues = query.data ?? [];
  const ids = queues.flatMap((queue) => (queue.threadId ? [queue.threadId] : [])).join("\0");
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
  // The trigger shows an executor's current or next card; the project's start queue is one more section of the list.
  const executors = queues.filter((queue) => queue.kind !== "start");
  const first = executors[0]?.entries[1] ?? executors[0]?.entries[0];
  const current = first?.position === 1;
  const others = Math.max(0, queues.length - 1);
  const startCards = queues.find((queue) => queue.kind === "start")?.entries.length ?? 0;
  const act = async (threadId: string, action: () => Promise<unknown>, focus?: { taskId: string | null; settled: (queues: QueueList) => boolean }) => {
    setError(null);
    try { await action(); if (focus) focusTarget.current = focus; await query.refresh(); } catch (cause) { focusTarget.current = null; setError({ threadId, message: errorMessage(cause) }); }
  };
  return <DropdownMenu onOpenChange={(open) => { if (open) {
    setBoundary(triggerRef.current?.closest("[data-dialog-scope]") ?? undefined);
    void query.refresh();
  } }}>
    {/* Shares the room the project name leaves with the manager control, as that control does, so the name is never cut. */}
    <span className="ml-2 flex min-w-14 grow basis-0 max-w-max items-center gap-1.5">
      <span className="min-w-0 truncate text-xs text-muted-foreground">Queue</span>
      <DropdownMenuTrigger asChild><Button ref={triggerRef} type="button" size="sm" variant="outline" className="h-6 min-w-11 max-w-56 shrink-[20] gap-1.5 overflow-hidden rounded-md px-2 text-xs font-normal shadow-none" aria-label={first ? `Queue: ${current ? "current" : "next"} ${first.key} ${first.title}${others ? `, ${others} more queues` : ""}` : startCards ? `Start queue: ${startCards} cards` : `Queue: ${queueStatus.toLowerCase()}`}>
        {current ? <Icon name="Play" className="size-3 shrink-0" /> : null}<span className="min-w-0 truncate">{first ? `${first.key} · ${first.title}` : startCards ? `Start queue · ${startCards}` : queueStatus}</span>{others ? <span className="shrink-0 text-muted-foreground">+{others}</span> : null}<Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
      </Button></DropdownMenuTrigger>
    </span>
    <DropdownMenuContent ref={contentRef} align="start" collisionBoundary={boundary} collisionPadding={8} mobileTitle="Queue" className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height,24rem))] w-max min-w-0 max-w-[min(48rem,var(--radix-dropdown-menu-content-available-width,100%))] overflow-x-hidden overflow-y-auto p-2">
      {query.error ? <p role="alert" className="text-destructive">{query.error}</p> : null}
      {!query.error && !queues.length ? <p role="status" className="px-2 py-1 text-sm text-muted-foreground">{query.data === undefined ? "Loading queue…" : "Queue is empty"}</p> : null}
      {queues.map((queue) => { const owner = queue.threadId ?? "start"; return <section key={owner} className="mb-2 text-xs">
        {queue.threadId ? <QueueHeading threadId={queue.threadId} working={states[queue.threadId]} /> : <div className="font-medium">Start queue</div>}
        {queue.entries.map((entry, index) => {
          const isDragging = drag?.taskId === entry.taskId && drag.threadId === owner;
          const dropEdge = over?.taskId === entry.taskId && drag?.threadId === owner ? over.edge : null;
          const dragState = isDragging ? "dragging" : dropEdge === "top" ? "drop-before" : dropEdge === "bottom" ? "drop-after" : undefined;
          return <div key={entry.taskId} draggable data-state={dragState} className={`relative flex items-center gap-2 py-1 ${isDragging ? "opacity-50" : ""}`} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; setDrag({ threadId: owner, taskId: entry.taskId, position: entry.position }); }} onDragEnd={() => { setDrag(null); setOver(null); }} onDragOver={(event) => { if (drag?.threadId !== owner || drag.taskId === entry.taskId) { setOver(null); return; } event.preventDefault(); setOver({ taskId: entry.taskId, edge: drag.position > entry.position ? "top" : "bottom" }); }} onDrop={(event) => { event.preventDefault(); if (drag?.threadId === owner && drag.taskId !== entry.taskId) void act(owner, () => rpc.call("queueMove", { taskId: drag.taskId, position: entry.position, actor: "owner" })); setDrag(null); setOver(null); }}>
          {dropEdge ? <span aria-hidden className={`absolute inset-x-0 h-0.5 bg-primary ${dropEdge === "top" ? "top-0" : "bottom-0"}`} /> : null}
          <span className="grid size-6 shrink-0 place-items-center tabular-nums">{entry.position === 1 && queue.kind !== "start" ? <Icon name="Play" className="size-4" /> : entry.position}</span>
          <DropdownMenuItem data-task-id={entry.taskId} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Delete" className="min-w-0 flex-1 whitespace-normal text-left max-md:hover:bg-state-hover" onSelect={() => navigation.go({ kind: "task", taskKey: entry.key })} onKeyDown={(event) => {
            const move = event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
            const remove = event.key === "Delete" || event.key === "Backspace";
            if (!move && !remove) return;
            event.preventDefault(); event.stopPropagation();
            if (move) { const position = entry.position + (event.key === "ArrowUp" ? -1 : 1); if (position < 1 || position > queue.entries.length) return; void act(owner, () => rpc.call("queueMove", { taskId: entry.taskId, position, actor: "owner" }), { taskId: entry.taskId, settled: (queues) => queues.some((item) => item.entries.some((other) => other.taskId === entry.taskId && other.position === position)) }); }
            else void act(owner, () => rpc.call("queueRemove", { taskId: entry.taskId, actor: "owner" }), { taskId: (queue.entries[index + 1] ?? queue.entries[index - 1])?.taskId ?? null, settled: (queues) => !queues.some((item) => item.entries.some((other) => other.taskId === entry.taskId)) });
          }}>
            <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
              <div>{entry.key} · {entry.title}</div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1">
                  <StatusIcon projectId={projectId} status={entry.status} />{statuses.label(entry.status)}
                </span>
                {entry.waiting?.blockers?.length ? <>
                  <span>Blocked by</span>
                  {entry.waiting.blockers.map((blocker) => <span key={blocker.key} className="inline-flex min-w-0 items-center gap-1">
                    <StatusIcon projectId={projectId} status={blocker.status} />
                    <span>{blocker.key} · {statuses.label(blocker.status)}</span>
                  </span>)}
                </> : entry.waiting ? <span className="min-w-0">{entry.waiting.detail}</span> : null}
              </div>
            </div>
          </DropdownMenuItem>
          <button type="button" tabIndex={-1} className="grid size-6 shrink-0 place-items-center" aria-label={`Remove ${entry.key} from the queue`} onClick={() => void act(owner, () => rpc.call("queueRemove", { taskId: entry.taskId, actor: "owner" }))}><Icon name="Trash2" className="size-3.5" /></button>
        </div>; })}
        {error?.threadId === owner ? <p role="alert" className="text-destructive">{error.message}</p> : null}
      </section>; })}
    </DropdownMenuContent>
  </DropdownMenu>;
}
function QueueHeading({ threadId, working }: { threadId: string; working?: boolean }) {
  const name = useThreadName(threadId);
  return <div className="font-medium">{name} · {working ? "working" : "idle"}</div>;
}
