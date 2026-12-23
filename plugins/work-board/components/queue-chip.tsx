import { useEffect, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import type { CardQueue } from "../shared/contract";

const titles = new Map<string, string>();

/** The executor thread's title, falling back to its id; read once per thread. */
export function useThreadName(threadId: string): string {
  const sdk = useSdk();
  const [resolved, setResolved] = useState<{ id: string; name: string }>();
  useEffect(() => {
    if (!threadId || titles.has(threadId)) return;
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
