import { useEffect, useState } from "react";
import { isCurrent, useThreadName } from "../../components/queue-chip";
import { useOpenThread } from "../../components/open-thread";
import { errorMessage } from "../../shared/errors";
import { readyPlace } from "../../shared/queue-place";
import type { CardQueue } from "../../shared/contract";
import { useTasksQuery, useTasksRpc } from "../../shell/data";
import { IconButton } from "./icon-button";
import { useStartNow } from "./over-limit";
import { ThreadChooserDialog } from "./thread-chooser-dialog";

const REREAD_MS = 60_000;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * The card's place in the project's queue as its own section, built like Sessions: the title and the icons to join, move or leave on one line, the place below.
 * The place is counted among the ready cards, as in the queue window; a waiting card says which one it takes when free, and the arrows change that number.
 * A card queued for a lead shows that thread; a card with no lead shows why it is not started yet (capacity changes without events, so it is read again every minute).
 * A lead's current card that can start has a Start now: it sends the card to that session (nothing starts by itself).
 */
export function QueueBlock({ taskId, projectId, taskKey, queue }: { taskId: string; projectId: string; taskKey: string; queue?: CardQueue }) {
  const rpc = useTasksRpc();
  const entries = useTasksQuery(async (client) => (await client.call("projectQueueList", { projectId })).entries, ["tasks:changed"], [projectId, queue?.threadId, queue?.kind, queue?.position], { enabled: !!queue });
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = entries.refresh;
  useEffect(() => {
    if (queue?.kind !== "start") return;
    const timer = setInterval(() => { void refresh(); }, REREAD_MS);
    return () => clearInterval(timer);
  }, [queue?.kind, refresh]);
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await action(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  const startNow = useStartNow({ taskId, projectId, taskKey, run: (call) => void act(call) });
  const spot = entries.data ? readyPlace(entries.data, taskId) : undefined;
  const takes = spot?.waiting ? `Takes place ${spot.place} when free` : null;
  const place = spot && !spot.waiting ? `${spot.place} of ${spot.total}` : null;
  const move = (position: number) => void act(async () => { await rpc.call("queueMove", { taskId, position, actor: "owner" }); await refresh(); });
  const entry = entries.data?.find((item) => item.taskId === taskId);
  const waiting = entry?.waiting ?? queue?.waiting;
  const startsHere = queue?.kind === "executor" && isCurrent(queue) && waiting && waiting.reason !== "blocked" && waiting.reason !== "start_unresolved";
  return (
    <section aria-label="Queue" className="mb-2 rounded-md border border-border px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">Queue</span>
        <span className="ml-auto flex items-center gap-2">
          {queue ? (
            <>
              <IconButton label="Move up in the queue" icon="ArrowUp" disabled={busy || !spot?.earlier} onClick={() => move(spot!.earlier!.position)} />
              <IconButton label="Move down in the queue" icon="ArrowDown" disabled={busy || !spot?.later} onClick={() => move(spot!.later!.position)} />
            </>
          ) : null}
          {startsHere ? <IconButton label="Start now" icon="Play" disabled={busy || startNow.asking} onClick={() => startNow.start({ kind: "thread" })} /> : null}
          {queue ? (
            <IconButton label="Remove from queue" icon="Trash2" disabled={busy} onClick={() => void act(() => rpc.call("queueRemove", { taskId, actor: "owner" }))} />
          ) : (
            <>
              <IconButton label="Add to the queue with no lead" icon="ListTodo" disabled={busy} onClick={() => void act(() => rpc.call("queueAdd", { taskId, start: true, actor: "owner" }))} />
              <IconButton label="Add to queue" icon="Plus" onClick={() => setChoosing(true)} />
            </>
          )}
        </span>
      </div>
      <div className="min-w-0 py-1">
        {queue?.kind === "start" ? (
          <>
            <div title="Queued with no lead">{["Queue", place, "No lead"].filter(Boolean).join(" · ")}</div>
            {waiting || takes ? <div className="text-muted-foreground [overflow-wrap:anywhere]">{[waiting?.detail, waiting?.readAt ? `read ${clock(waiting.readAt)}` : null, takes].filter(Boolean).join(" · ")}</div> : null}
          </>
        ) : queue?.threadId ? (
          <>
            <QueuePlace threadId={queue.threadId} place={place} />
            {waiting || takes ? <div className="text-muted-foreground [overflow-wrap:anywhere]">{[waiting?.detail, takes].filter(Boolean).join(" · ")}</div> : null}
          </>
        ) : <span className="text-muted-foreground">None</span>}
        {error ? <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
      </div>
      {startNow.dialog}
      {choosing ? <ThreadChooserDialog kind="queue" taskId={taskId} projectId={projectId} onClose={() => setChoosing(false)} /> : null}
    </section>
  );
}

/** One line, cut with an ellipsis; the whole text is in the tooltip. */
function QueuePlace({ threadId, place }: { threadId: string; place: string | null }) {
  const name = useThreadName(threadId);
  const open = useOpenThread();
  return <div className="flex min-w-0 items-baseline" title={place ? `${place} · ${name}` : name}>{place ? <span className="shrink-0 whitespace-pre">{`${place} · `}</span> : null}<button type="button" className="min-w-0 truncate text-left hover:underline" onClick={() => open(threadId)}>{name}</button></div>;
}
