import { useEffect, useState } from 'react';
import { useSdk } from '@get-bb/plugin-sdk/app';
import { spawnGateBrief } from './spawn-gate-message';

/** The first native request can already be visible to bb while the Agent Hub list is catching up. */
export function useFirstSpawnRequest(
  threadId: string | undefined, enabled: boolean, waiting: boolean, queueStamp: number | undefined,
) {
  const sdk = useSdk();
  const [first, setFirst] = useState<{ threadId: string; brief: string | null | undefined }>();
  const current = first?.threadId === threadId ? first : undefined;
  const known = current?.brief !== undefined;
  useEffect(() => {
    if (!threadId || !enabled || known) return;
    const controller = new AbortController();
    const { signal } = controller;
    const events = sdk.threads.events;
    const read = async () => {
      const firstRequest = async () => (await events.list({
        threadId, types: ['client/turn/requested'], order: 'asc', limit: '1', signal,
      }))[0];
      let row = await firstRequest();
      if (!row && !signal.aborted) {
        setFirst(old => old?.threadId === threadId && old.brief === undefined ? old : { threadId, brief: undefined });
      }
      while (!row && !signal.aborted && waiting && typeof events.wait === 'function') {
        const startedAt = Date.now();
        const arrived = await events.wait({ threadId, type: 'client/turn/requested', afterSeq: '0', waitMs: '30000', signal });
        if (signal.aborted) return;
        if (arrived) {
          row = await firstRequest();
          // A request can be removed between the wait receipt and the ordered read.
          if (!row) return;
        } else if (Date.now() - startedAt < 29000) {
          // A host that cannot wait can return immediately. Let the queue and status drive retries.
          return;
        }
      }
      if (!row || signal.aborted) return;
      const { originPluginId, input } = row.data as {
        originPluginId?: string | null;
        input?: { type: string; text?: string; visibility?: string }[];
      };
      const text = input?.filter(part => part.type === 'text' && part.visibility !== 'agent-only').map(part => part.text).join('\n');
      setFirst({ threadId, brief: originPluginId === 'spawn-gate' && text ? spawnGateBrief(text) : null });
    };
    void read().catch(() => {
      // BB can be between queue states or reconnecting; a queue stamp or a thread-state change will retry.
    });
    return () => controller.abort();
  }, [sdk, threadId, enabled, known, waiting, queueStamp]);
  return current;
}
