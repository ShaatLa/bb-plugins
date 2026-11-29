import { useEffect, useState } from "react";
import { useThreadName } from "../../components/queue-chip";
import { useOpenThread } from "../../components/open-thread";
import { errorMessage } from "../../shared/errors";
import type { CardQueue } from "../../shared/contract";
import { useTasksQuery, useTasksRpc } from "../../shell/data";
import { IconButton } from "./icon-button";
import { ThreadChooserDialog } from "./thread-chooser-dialog";

const REREAD_MS = 60_000;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * The card's place in a work queue as its own section, built like Sessions: the title and the icons to join, move or leave on one line, the place below.
 * An executor's queue shows its thread; the project's start queue shows why the card is not started yet (capacity changes without events, so it is read again every minute).
 * The first card of an executor's queue that can start has a Start now: it sends the card to that session (nothing starts by itself).
 */
export function QueueBlock({ taskId, projectId, queue }: { taskId: string; projectId: string; queue?: CardQueue }) {
  const rpc = useTasksRpc();
  const queues = useTasksQuery(async (client) => (await client.call("queueList", { projectId })).queues, ["tasks:changed"], [projectId, queue?.threadId, queue?.kind], { enabled: !!queue });
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = queues.refresh;
  useEffect(() => {
    if (queue?.kind !== "start") return;
    const timer = setInterval(() => { void refresh(); }, REREAD_MS);
    return () => clearInterval(timer);
  }, [queue?.kind, refresh]);
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const mine = queues.data?.find((item) => item.kind === queue?.kind && item.threadId === queue?.threadId);
  const entry = mine?.entries.find((item) => item.taskId === taskId);
  const waiting = entry?.waiting ?? queue?.waiting;
  const startsHere = queue?.kind === "executor" && queue.position === 1 && waiting && waiting.reason !== "blocked" && waiting.reason !== "scheduled";
  return (
    <section aria-label="Queue" className="mb-2 rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Queue</span>
        <span className="ml-auto flex items-center gap-2">
          {queue?.kind === "start" ? (
            <>
              <IconButton label="Move up in the start queue" icon="ArrowUp" disabled={busy || queue.position <= 1} onClick={() => void act(() => rpc.call("queueMove", { taskId, position: queue.position - 1, actor: "owner" }))} />
              <IconButton label="Move down in the start queue" icon="ArrowDown" disabled={busy || (mine ? queue.position >= mine.entries.length : false)} onClick={() => void act(() => rpc.call("queueMove", { taskId, position: queue.position + 1, actor: "owner" }))} />
            </>
          ) : null}
          {startsHere ? <IconButton label="Start now" icon="Play" disabled={busy} onClick={() => void act(() => rpc.call("startNow", { taskId, launch: { kind: "thread" }, actor: "owner" }))} /> : null}
          {queue ? (
            <IconButton label="Remove from queue" icon="Trash2" disabled={busy} onClick={() => void act(() => rpc.call("queueRemove", { taskId, actor: "owner" }))} />
          ) : (
            <>
              <IconButton label="Add to the start queue" icon="ListOrdered" disabled={busy} onClick={() => void act(() => rpc.call("queueAdd", { taskId, start: true, actor: "owner" }))} />
              <IconButton label="Add to queue" icon="Plus" onClick={() => setChoosing(true)} />
            </>
          )}
        </span>
      </div>
      <div className="min-w-0 py-1">
        {queue?.kind === "start" ? (
          <>
            <div title="The project's start queue">{`Start queue · ${mine ? `${queue.position} of ${mine.entries.length}` : `#${queue.position}`}`}</div>
            {waiting ? <div className="text-muted-foreground [overflow-wrap:anywhere]">{waiting.detail}{waiting.readAt ? ` · read ${clock(waiting.readAt)}` : ""}</div> : null}
          </>
        ) : queue?.threadId ? (
          <>
            <QueuePlace queue={queue} threadId={queue.threadId} total={mine?.entries.length} />
            {waiting ? <div className="text-muted-foreground [overflow-wrap:anywhere]">{waiting.detail}</div> : null}
          </>
        ) : <span className="text-muted-foreground">None</span>}
        {error ? <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
      </div>
      {choosing ? <ThreadChooserDialog kind="queue" taskId={taskId} projectId={projectId} onClose={() => setChoosing(false)} /> : null}
    </section>
  );
}

/** One line, cut with an ellipsis; the whole text is in the tooltip. */
function QueuePlace({ queue, threadId, total }: { queue: CardQueue; threadId: string; total?: number | undefined }) {
  const name = useThreadName(threadId);
  const open = useOpenThread();
  const place = total === undefined ? `#${queue.position}` : `${queue.position} of ${total}`;
  return <div className="flex min-w-0 items-baseline" title={`${place} · ${name}`}><span className="shrink-0 whitespace-pre">{`${place} · `}</span><button type="button" className="min-w-0 truncate text-left hover:underline" onClick={() => open(threadId)}>{name}</button></div>;
}
