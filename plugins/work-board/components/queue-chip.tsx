import { Icon } from "@/components/ui/icon";
import { useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import type { CardQueue } from "../shared/contract";

const titles = new Map<string, string>();

/** The executor thread's title, falling back to its id; read once per thread. */
export function useThreadName(threadId: string): string {
  const sdk = useSdk();
  const [resolved, setResolved] = useState<{ id: string; name: string }>();
  useEffect(() => {
    if (titles.has(threadId)) return;
    let cancelled = false;
    sdk.threads.get({ threadId }).then((thread) => {
      const title = thread.title || thread.titleFallback;
      if (title) titles.set(threadId, title);
      if (!cancelled && title) setResolved({ id: threadId, name: title });
    }, () => {});
    return () => { cancelled = true; };
  }, [sdk, threadId]);
  return titles.get(threadId) ?? (resolved?.id === threadId ? resolved.name : threadId);
}

/** A lead's first card is its current one; the numbers are project-wide ranks, so a card may be current at any rank. */
export const isCurrent = (queue: CardQueue) => (queue.lanePosition ?? queue.position) === 1;
export const queueLabel = (queue: CardQueue, thread: string, total?: number) => `Queue of ${thread} · ${isCurrent(queue) ? "current" : total === undefined ? `#${queue.position}` : `${queue.position} of ${total}`}`;

const CHIP = "inline-flex max-w-full items-center rounded-full border border-border px-1.5 py-0.5 text-2xs text-muted-foreground";
/** "Queue #N" on a card queued with no lead (its tooltip says why it waits); "Queue of thread" on a card queued for a lead. */
export function QueueChip({ queue, total, compactOpen }: { queue?: CardQueue; total?: number; compactOpen?: () => void }) {
  if (!queue) return null;
  if (queue.kind === "start") return <span className={CHIP} title={queue.waiting?.detail}><span className="truncate">Queue #{queue.position}</span></span>;
  return <QueueChipText queue={queue} threadId={queue.threadId!} total={total} compactOpen={compactOpen} />;
}
function QueueChipText({ queue, threadId, total, compactOpen }: { queue: CardQueue; threadId: string; total?: number; compactOpen?: () => void }) {
  const name = useThreadName(threadId);
  const label = queueLabel(queue, name, total);
  if (compactOpen) {
    return (
      <button type="button" className={`${CHIP} relative shrink-0 gap-1 tabular-nums`} title={label} aria-label={label} onClick={compactOpen}>
        <Icon name="ListTodo" className="size-3 shrink-0" aria-hidden />
        {isCurrent(queue) ? null : `#${queue.position}`}
      </button>
    );
  }
  return <span className={CHIP} title={threadId}><span className="truncate">{label}</span></span>;
}
