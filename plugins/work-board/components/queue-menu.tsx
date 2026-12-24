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

type QueueList = readonly { taskId: string; position: number }[];

// A skipped card keeps its underlying rank; behind-head cards remain in launch order.
function isWaiting(entry: { threadId: string | null; waiting?: { reason: string } }): boolean {
  const reason = entry.waiting?.reason;
  return (reason === "behind_head" && entry.threadId !== null) || reason === "blocked" || reason === "auto_skipped" || reason === "start_unresolved" || reason === "delivery_held";
}

function reasonText(waiting: { reason: string; detail: string }, next: boolean): string {
  const detail = waiting.detail.replace(/^not started automatically: /, "");
  if (/the card waits for (an owner |a )?decision/.test(detail)) return "Waits for your answer";
  if (waiting.reason === "project_limit") return `${next ? "Next. " : ""}Waits for a free place: ${detail.replace(/^project active-card limit: /, "").replace(" slots in use", " taken")}`;
  return detail;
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
  const [drag, setDrag] = useState<{ taskId: string; position: number } | null>(null);
  const [over, setOver] = useState<{ taskId: string; edge: "top" | "bottom" } | null>(null);
  // Where focus goes after a keyboard change, consumed only by data that already shows the change (a stale read can land first).
  const focusTarget = useRef<{ taskId: string | null; settled: (entries: QueueList) => boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [boundary, setBoundary] = useState<Element>();
  const contentRef = useRef<HTMLDivElement>(null);
  const entries = query.data ?? [];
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
  const first = ready[0];
  const others = Math.max(0, entries.length - 1);
  const act = async (action: () => Promise<unknown>, focus?: { taskId: string | null; settled: (entries: QueueList) => boolean }) => {
    setError(null);
    try { await action(); if (focus) focusTarget.current = focus; await query.refresh(); } catch (cause) { focusTarget.current = null; setError(errorMessage(cause)); }
  };
  return <DropdownMenu onOpenChange={(open) => { if (open) {
    setBoundary(triggerRef.current?.closest("[data-dialog-scope]") ?? undefined);
    void query.refresh();
  } }}>
    {/* Shares the room the project name leaves with the manager control, as that control does, so the name is never cut. */}
    <span className="ml-2 flex min-w-14 grow basis-0 max-w-max items-center gap-1.5">
      <span className="min-w-0 truncate text-xs text-muted-foreground">Queue</span>
      <DropdownMenuTrigger asChild><Button ref={triggerRef} type="button" size="sm" variant="outline" className="h-6 min-w-11 max-w-56 shrink-[20] gap-1.5 overflow-hidden rounded-md px-2 text-xs font-normal shadow-none" aria-label={first ? `Queue: next ${first.key} ${first.title}${others ? `, ${others} more cards` : ""}` : query.data && !query.error && entries.length ? `Queue: nothing to start, ${waiting.length} waiting` : `Queue: ${queueStatus.toLowerCase()}`}>
        <span className="min-w-0 truncate">{first ? `${first.key} · ${first.title}` : query.data && !query.error && entries.length ? "Nothing to start" : queueStatus}</span>{first && others ? <span className="shrink-0 text-muted-foreground">+{others}</span> : !first && query.data && !query.error && entries.length ? <span className="shrink-0 text-muted-foreground">{waiting.length} waiting</span> : null}<Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" />
      </Button></DropdownMenuTrigger>
    </span>
    <DropdownMenuContent ref={contentRef} align="start" collisionBoundary={boundary} collisionPadding={8} mobileTitle="Queue" className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height,24rem))] w-max min-w-0 max-w-[min(48rem,var(--radix-dropdown-menu-content-available-width,100%))] overflow-x-hidden overflow-y-auto p-2">
      {query.error ? <p role="alert" className="text-destructive">{query.error}</p> : null}
      {query.data === undefined && !query.error ? <p role="status" className="px-2 py-1 text-sm text-muted-foreground">Loading queue…</p> : null}
      {query.data && !query.error && !entries.length ? <p className="px-2 py-1 text-sm text-muted-foreground">Queue is empty</p> : null}
      {query.data && !query.error && entries.length ? ([{ title: "Ready to start", rows: ready }, { title: "Waiting", rows: waiting }] as const).map(({ title, rows }) => <section key={title} aria-label={title} className="mb-2 border-b border-border pb-2 text-xs last:border-0">
        <div className="flex flex-wrap items-baseline gap-2 px-2 py-2"><strong className="text-sm">{title}</strong><span className="text-muted-foreground">{rows.length}</span>{title === "Waiting" ? <span className="text-muted-foreground">Each keeps its place and joins the list above once it is free</span> : null}</div>
        {title === "Ready to start" && !rows.length ? <p className="px-2 pb-2 text-sm text-muted-foreground">Every card waits for something. A free place stays empty until one of them is free.</p> : null}
        {rows.map((entry, index) => {
          const isDragging = drag?.taskId === entry.taskId;
          const dropEdge = over?.taskId === entry.taskId ? over.edge : null;
          const dragState = isDragging ? "dragging" : dropEdge === "top" ? "drop-before" : dropEdge === "bottom" ? "drop-after" : undefined;
          const showReason = title === "Waiting" || (entry.waiting?.reason !== "behind_head" && (index === 0 || entry.waiting?.reason === "auto_refused" || entry.waiting?.reason === "auto_retry_wait"));
          return <div key={entry.taskId} draggable data-state={dragState} className={`relative flex items-start gap-2 py-1 ${isDragging ? "opacity-50" : ""}`} onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; setDrag({ taskId: entry.taskId, position: entry.position }); }} onDragEnd={() => { setDrag(null); setOver(null); }} onDragOver={(event) => { if (!drag || drag.taskId === entry.taskId || !rows.some((row) => row.taskId === drag.taskId)) { setOver(null); return; } event.preventDefault(); setOver({ taskId: entry.taskId, edge: drag.position > entry.position ? "top" : "bottom" }); }} onDrop={(event) => { event.preventDefault(); if (drag && drag.taskId !== entry.taskId && rows.some((row) => row.taskId === drag.taskId)) void act(() => rpc.call("queueMove", { taskId: drag.taskId, position: entry.position, actor: "owner" })); setDrag(null); setOver(null); }}>
          {dropEdge ? <span aria-hidden className={`absolute inset-x-0 h-0.5 bg-primary ${dropEdge === "top" ? "top-0" : "bottom-0"}`} /> : null}
          <span className="flex min-w-6 shrink-0 items-center justify-end pt-1.5 tabular-nums text-muted-foreground">{title === "Ready to start" ? index + 1 : <Icon name={entry.waiting?.reason === "blocked" ? "Lock" : "CircleHelp"} className="size-3" />}</span>
          <DropdownMenuItem data-task-id={entry.taskId} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Delete" className="min-w-0 flex-1 whitespace-normal text-left max-md:hover:bg-state-hover" onSelect={() => navigation.go({ kind: "task", taskKey: entry.key })} onKeyDown={(event) => {
            const move = event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
            const remove = event.key === "Delete" || event.key === "Backspace";
            if (!move && !remove) return;
            event.preventDefault(); event.stopPropagation();
            if (move) { const other = rows[index + (event.key === "ArrowUp" ? -1 : 1)]; if (!other) return; const position = other.position; void act(() => rpc.call("queueMove", { taskId: entry.taskId, position, actor: "owner" }), { taskId: entry.taskId, settled: (list) => list.some((item) => item.taskId === entry.taskId && item.position === position) }); }
            else void act(() => rpc.call("queueRemove", { taskId: entry.taskId, actor: "owner" }), { taskId: (rows[index + 1] ?? rows[index - 1])?.taskId ?? null, settled: (list) => !list.some((item) => item.taskId === entry.taskId) });
          }}>
            <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
              <div>{entry.key} · {entry.title}</div>
              {entry.threadId || (showReason && entry.waiting) ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                {entry.threadId ? <LeadName threadId={entry.threadId} working={states[entry.threadId]} /> : null}
                {showReason && entry.waiting?.blockers?.length ? <><span>Blocked by</span>{entry.waiting.blockers.map((blocker) => <span key={blocker.key} className="inline-flex min-w-0 items-center gap-1"><StatusIcon projectId={projectId} status={blocker.status} /><span>{blocker.key} · {statuses.label(blocker.status)}</span></span>)}</> : showReason && entry.waiting ? <span className="min-w-0">{reasonText(entry.waiting, title === "Ready to start" && index === 0)}</span> : null}
              </div> : null}
            </div>
          </DropdownMenuItem>
          <button type="button" tabIndex={-1} className="grid size-6 shrink-0 place-items-center" aria-label={`Remove ${entry.key} from the queue`} onClick={() => void act(() => rpc.call("queueRemove", { taskId: entry.taskId, actor: "owner" }))}><Icon name="Trash2" className="size-3.5" /></button>
        </div>; })}
      </section>) : null}
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    </DropdownMenuContent>
  </DropdownMenu>;
}
function LeadName({ threadId, working }: { threadId: string; working?: boolean | undefined }) {
  const name = useThreadName(threadId);
  return <span className="min-w-0 font-medium">{name} · {working ? "working" : "idle"}</span>;
}
