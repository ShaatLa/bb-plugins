import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { visibleQueueText, type QueueRow } from './queue-message';
import { displayQueueOrder, flattenTextParts } from './queue-order';

export const AUTO_MERGE_SEPARATOR = '\n\n---\n\n';
export const MAX_MERGED_CHARS = 24_000;
export const MAX_MERGED_PARTS = 10;

type PendingDelete = { earlierId: string; laterId: string; laterUpdatedAt: number };

const countParts = (text: string) => text.split(AUTO_MERGE_SEPARATOR).length;

function isPreconditionOrBusy(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  const message = error instanceof Error ? error.message : String(error);
  return status === 409 || status === 412 || /\bHTTP (?:409|412)\b|already being sent|precondition/i.test(message);
}

/**
 * Only unsent thread-to-thread rows (`senderThreadId !== null && originPluginId === null`) are eligible.
 * Owner rows, all plugin-origin rows (including work-board), and plugin-held rows (including concurrency-limit)
 * stay excluded on both sides of any candidate pair.
 */
export function isAutoMergeEligible(row: QueueRow, prevRow?: QueueRow): boolean {
  return (
    row.editable &&
    (row.state === 'queued' || row.state === 'waiting') &&
    row.sendAt === null &&
    row.payload.kind === 'inline' &&
    !row.systemNotice &&
    !row.failureReason &&
    !row.groupWithNext &&
    !prevRow?.groupWithNext &&
    (!row.waitingOn || row.waitingOn.kind !== 'plugin') &&
    row.senderThreadId !== null &&
    row.originPluginId === null &&
    row.content.every(part => part.type === 'text' && !part.visibility) &&
    visibleQueueText(row).trim().length > 0
  );
}

export function canAutoMergePair(earlier: QueueRow, later: QueueRow): boolean {
  if (
    earlier.threadId !== later.threadId ||
    earlier.senderThreadId === null ||
    earlier.senderThreadId !== later.senderThreadId ||
    earlier.model !== later.model ||
    earlier.reasoningLevel !== later.reasoningLevel ||
    earlier.permissionMode !== later.permissionMode ||
    earlier.serviceTier !== later.serviceTier
  ) {
    return false;
  }
  const earlierText = flattenTextParts(earlier).text;
  const laterText = flattenTextParts(later).text;
  const combinedChars = earlierText.length + AUTO_MERGE_SEPARATOR.length + laterText.length;
  const combinedParts = countParts(earlierText) + countParts(laterText);
  return combinedChars <= MAX_MERGED_CHARS && combinedParts <= MAX_MERGED_PARTS;
}

export function mergedThreadInput(earlier: QueueRow, later: QueueRow) {
  const first = flattenTextParts(earlier);
  const second = flattenTextParts(later);
  const text = first.text + AUTO_MERGE_SEPARATOR + second.text;
  const offset = first.text.length + AUTO_MERGE_SEPARATOR.length;
  const mentions = [
    ...first.mentions,
    ...second.mentions.map(mention => ({ ...mention, start: mention.start + offset, end: mention.end + offset })),
  ];
  return [{ type: 'text' as const, text, mentions }];
}

export function findAutoMergePair(rows: QueueRow[], skip?: (earlierId: string, laterId: string) => boolean): [QueueRow, QueueRow] | null {
  for (let i = 0; i + 1 < rows.length; i++) {
    const earlier = rows[i]!, later = rows[i + 1]!;
    if (skip?.(earlier.id, later.id)) continue;
    if (isAutoMergeEligible(earlier, rows[i - 1]) && isAutoMergeEligible(later, earlier) && canAutoMergePair(earlier, later)) {
      return [earlier, later];
    }
  }
  return null;
}

export function createAutoMerger(bb: BbPluginApi, isEnabled: () => boolean) {
  const chains = new Map<string, Promise<void>>();
  // In-memory record of update-succeeded / delete-failed pairs. Lost on plugin restart;
  // after a restart a leftover row is treated as a normal candidate and may append again (lossless duplicate).
  const pendingDeletes = new Map<string, Map<string, PendingDelete>>();
  let disposed = false;

  const pairKey = (earlierId: string, laterId: string) => `${earlierId}:${laterId}`;

  async function processThread(threadId: string) {
    if (disposed || !isEnabled()) return;
    const messages = bb.sdk.threads.queuedMessages;
    for (let step = 0; step < 32; step++) {
      if (disposed || !isEnabled()) return;
      let ordered: QueueRow[];
      try {
        ordered = displayQueueOrder(await messages.list({ threadId }));
      } catch (error) {
        bb.log.warn(`auto-merge list failed thread=${threadId}: ${String(error)}`);
        return;
      }

      const pendingMap = pendingDeletes.get(threadId);
      if (pendingMap) {
        for (const [key, entry] of pendingMap) {
          const eRow = ordered.find(r => r.id === entry.earlierId);
          const lRow = ordered.find(r => r.id === entry.laterId);
          if (!eRow || !lRow || lRow.updatedAt !== entry.laterUpdatedAt) pendingMap.delete(key);
        }
        if (pendingMap.size === 0) pendingDeletes.delete(threadId);
      }

      // First try compensating any recorded failed delete for an adjacent eligible pair.
      let compensated = false;
      if (pendingMap) {
        for (let i = 0; i + 1 < ordered.length; i++) {
          const earlier = ordered[i]!, later = ordered[i + 1]!;
          const key = pairKey(earlier.id, later.id);
          const pending = pendingMap.get(key);
          if (!pending || pending.laterUpdatedAt !== later.updatedAt) continue;
          if (!isAutoMergeEligible(earlier, ordered[i - 1]) || !isAutoMergeEligible(later, earlier)) continue;

          const holds: { target: { threadId: string; queuedMessageId: string }; expiresAt: number }[] = [];
          try {
            const reqAt = Date.now();
            const target = { threadId, queuedMessageId: later.id };
            const { leaseMs } = await messages.experimental_holdForEdit(target);
            holds.push({ target, expiresAt: reqAt + leaseMs });
            const latest = displayQueueOrder(await messages.list({ threadId }));
            const latestIdx = latest.findIndex(r => r.id === later.id);
            const latestLater = latestIdx >= 0 ? latest[latestIdx] : undefined;
            if (!latestLater || latestLater.updatedAt !== later.updatedAt || !isAutoMergeEligible(latestLater, latest[latestIdx - 1]) || Date.now() >= holds[0]!.expiresAt) {
              pendingMap.delete(key);
              if (pendingMap.size === 0) pendingDeletes.delete(threadId);
              return;
            }
            await messages.delete(target);
            pendingMap.delete(key);
            if (pendingMap.size === 0) pendingDeletes.delete(threadId);
            bb.log.info(`auto-merge thread=${threadId} source=thread:${earlier.senderThreadId} kept=${earlier.id} removed=${later.id} kind=thread-tell at=${new Date().toISOString()}`);
            compensated = true;
          } catch (error) {
            if (!isPreconditionOrBusy(error)) bb.log.warn(`auto-merge-delete-failed thread=${threadId} kept=${earlier.id} removed=${later.id} error=${String(error)}`);
            return;
          } finally {
            await Promise.allSettled(holds.map(({ target }) => messages.experimental_releaseEditHold(target)));
          }
          break;
        }
      }
      if (compensated) continue;

      const pair = findAutoMergePair(ordered, (eId, lId) => !!pendingMap?.has(pairKey(eId, lId)));
      if (!pair) return;
      const [earlier, later] = pair;
      const first = { threadId, queuedMessageId: earlier.id };
      const second = { threadId, queuedMessageId: later.id };
      const holds: { target: typeof first; expiresAt: number }[] = [];
      let saved = false;
      try {
        for (const target of [first, second]) {
          const requestedAt = Date.now();
          const { leaseMs } = await messages.experimental_holdForEdit(target);
          holds.push({ target, expiresAt: requestedAt + leaseMs });
        }
        const current = displayQueueOrder(await messages.list({ threadId }));
        const idx = current.findIndex(r => r.id === earlier.id);
        const currentEarlier = idx >= 0 ? current[idx] : undefined;
        const currentLater = idx >= 0 ? current[idx + 1] : undefined;
        if (
          !currentEarlier || !currentLater ||
          currentEarlier.id !== earlier.id || currentLater.id !== later.id ||
          currentEarlier.updatedAt !== earlier.updatedAt || currentLater.updatedAt !== later.updatedAt ||
          !isAutoMergeEligible(currentEarlier, current[idx - 1]) ||
          !isAutoMergeEligible(currentLater, currentEarlier) ||
          !canAutoMergePair(currentEarlier, currentLater) ||
          holds.some(hold => Date.now() >= hold.expiresAt)
        ) {
          return;
        }

        await messages.update({
          ...first,
          expectedUpdatedAt: currentEarlier.updatedAt,
          input: mergedThreadInput(currentEarlier, currentLater),
        });
        saved = true;

        const latest = displayQueueOrder(await messages.list({ threadId }));
        const latestIdx = latest.findIndex(r => r.id === currentLater.id);
        const latestLater = latestIdx >= 0 ? latest[latestIdx] : undefined;
        if (
          !latestLater ||
          latestLater.updatedAt !== currentLater.updatedAt ||
          !isAutoMergeEligible(latestLater, latest[latestIdx - 1]) ||
          Date.now() >= holds[1]!.expiresAt
        ) {
          if (latestLater && latestLater.updatedAt === currentLater.updatedAt) {
            bb.log.warn(`auto-merge-delete-failed thread=${threadId} kept=${currentEarlier.id} removed=${currentLater.id} error=post-update re-check failed`);
            let map = pendingDeletes.get(threadId);
            if (!map) { map = new Map(); pendingDeletes.set(threadId, map); }
            map.set(pairKey(currentEarlier.id, currentLater.id), { earlierId: currentEarlier.id, laterId: currentLater.id, laterUpdatedAt: currentLater.updatedAt });
          }
          return;
        }

        try {
          await messages.delete(second);
        } catch (firstDeleteErr) {
          // Compensation: re-read once and retry delete if later is still intact and hold valid.
          let retried = false;
          try {
            const retryList = displayQueueOrder(await messages.list({ threadId }));
            const retryIdx = retryList.findIndex(r => r.id === currentLater.id);
            const retryLater = retryIdx >= 0 ? retryList[retryIdx] : undefined;
            if (retryLater && retryLater.updatedAt === currentLater.updatedAt && isAutoMergeEligible(retryLater, retryList[retryIdx - 1]) && Date.now() < holds[1]!.expiresAt) {
              await messages.delete(second);
              retried = true;
            }
          } catch (retryErr) {
            bb.log.warn(`auto-merge-delete-failed thread=${threadId} kept=${currentEarlier.id} removed=${currentLater.id} error=${String(retryErr)}`);
            let map = pendingDeletes.get(threadId);
            if (!map) { map = new Map(); pendingDeletes.set(threadId, map); }
            map.set(pairKey(currentEarlier.id, currentLater.id), { earlierId: currentEarlier.id, laterId: currentLater.id, laterUpdatedAt: currentLater.updatedAt });
            return;
          }
          if (!retried) {
            bb.log.warn(`auto-merge-delete-failed thread=${threadId} kept=${currentEarlier.id} removed=${currentLater.id} error=${String(firstDeleteErr)}`);
            let map = pendingDeletes.get(threadId);
            if (!map) { map = new Map(); pendingDeletes.set(threadId, map); }
            map.set(pairKey(currentEarlier.id, currentLater.id), { earlierId: currentEarlier.id, laterId: currentLater.id, laterUpdatedAt: currentLater.updatedAt });
            return;
          }
        }

        bb.log.info(`auto-merge thread=${threadId} source=thread:${currentEarlier.senderThreadId} kept=${currentEarlier.id} removed=${currentLater.id} kind=thread-tell at=${new Date().toISOString()}`);
      } catch (error) {
        if (!saved && isPreconditionOrBusy(error)) return;
        bb.log.warn(`auto-merge failed thread=${threadId} kept=${earlier.id} removed=${later.id} error=${String(error)}`);
        return;
      } finally {
        await Promise.allSettled(holds.map(({ target }) => messages.experimental_releaseEditHold(target)));
      }
    }
  }

  return {
    schedule(threadId: string): Promise<void> {
      if (disposed || !isEnabled()) return Promise.resolve();
      const prev = chains.get(threadId) ?? Promise.resolve();
      const next = prev.then(() => processThread(threadId)).catch(() => {});
      chains.set(threadId, next);
      void next.finally(() => { if (chains.get(threadId) === next) chains.delete(threadId); });
      return next;
    },
    clear(threadId: string) {
      pendingDeletes.delete(threadId);
    },
    async dispose() {
      disposed = true;
      await Promise.allSettled([...chains.values()]);
      chains.clear();
      pendingDeletes.clear();
    },
  };
}
