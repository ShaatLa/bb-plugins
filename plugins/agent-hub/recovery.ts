import type { BbPluginApi, MessageDispatchHookContext } from '@get-bb/plugin-sdk';
import { mentionsForText } from './mentions';
import { deliveryError } from './delivery';

export const DRAFT_WAIT = 'Draft';
export const RECOVERY_WAIT = 'Waiting for the thread to recover';
export const VERIFY_RETRY_WAIT = 'Checking whether a retry is booked';
const MIN_DELAY = 60_000;
const MAX_DELAY = 15 * MIN_DELAY;
const LOOKUP_TIMEOUT = 1000;
type QueueRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['queue']['list']>>[number];
type Storage = ReturnType<BbPluginApi['storage']['database']>;
type Thread = Awaited<ReturnType<BbPluginApi['sdk']['threads']['get']>>;

const isBookedRetry = (row: QueueRow): row is QueueRow & {payload: Extract<QueueRow['payload'], {kind:'retry'}>} =>
  row.payload.kind === 'retry' && row.state !== 'failed_exhausted' && row.waitingOn?.kind !== 'superseded';

export function registerRecovery(bb: BbPluginApi, db: Storage | null) {
  const held = new Map<string, string>();
  const changedDuringStartup = new Set<string>();
  const reporting = new Set<string>();
  const observations = new Map<string, {pending: number}>();
  let hydrating = true;
  let disposed = false;
  let checking = false;
  let checkAgain = false;

  function holdsFor(row: QueueRow, reason: string) {
    return row.waitingOn?.kind === 'plugin' && row.waitingOn.pluginId === bb.pluginId
      && row.waitingOn.reason === reason;
  }

  function isRecovery(row: QueueRow) {
    return holdsFor(row, RECOVERY_WAIT) || holdsFor(row, VERIFY_RETRY_WAIT);
  }

  function isUnreportedChildHold(row: QueueRow) {
    // Parent lines carry their child's sender id and never generate another line.
    return row.senderThreadId == null && holdsFor(row, RECOVERY_WAIT);
  }

  function hasHeld(threadId: string) {
    return [...held.values()].includes(threadId);
  }

  async function listQueue(threadId: string) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Retry queue read timed out'));
      }, LOOKUP_TIMEOUT);
    });
    try {
      return await Promise.race([bb.sdk.threads.queue.list({threadId, signal:controller.signal}), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function reportParent(thread: Thread) {
    const {id, parentThreadId, parentNotifications} = thread;
    if (!db || !parentThreadId || parentNotifications === 'off' || reporting.has(id) || disposed) return;
    reporting.add(id);
    try {
      const rows = await listQueue(id);
      const retry = rows.find(isBookedRetry);
      if (disposed || !retry || !rows.some(isUnreportedChildHold)) return;
      const episode = retry.payload.retryOfTurnRequestId;
      const claim = db.prepare('INSERT OR IGNORE INTO recovery_parent_notices (child_thread_id,retry_request_id) VALUES (?,?)')
        .run(id, episode);
      if (!claim.changes) return;
      // Claim before sending so a lost receipt or restart cannot duplicate this episode.
      const text = `Agent Hub is holding a message for failed child @thread:${id} while its retry is booked.`;
      const mentions = mentionsForText(text, () => ({label:thread.title ?? id, projectId:thread.projectId}));
      try {
        const result = await bb.sdk.threads.send({
          threadId: parentThreadId,
          senderThreadId: id,
          mode: 'queue-if-active',
          input: [{type:'text', text, mentions}],
        });
        if (!result.ok) throw new Error('Not sent: bb refused the parent notification');
      } catch (error) {
        const message = deliveryError(error);
        if (message.startsWith('Not sent:')) {
          db.prepare('DELETE FROM recovery_parent_notices WHERE child_thread_id=? AND retry_request_id=?')
            .run(id, episode);
        }
        throw new Error(message);
      }
    } catch (error) {
      bb.log.warn(`Agent Hub parent notification: ${String(error)}`);
    } finally {
      reporting.delete(id);
    }
  }

  async function recheck() {
    checkAgain = true;
    if (checking) return;
    checking = true;
    try {
      while (checkAgain && !disposed) {
        checkAgain = false;
        await bb.experimental_hooks.recheck('message.dispatch');
      }
    } catch (error) {
      bb.log.warn(`Agent Hub recovery recheck: ${String(error)}`);
    } finally {
      checking = false;
    }
  }

  async function observeHold(entry: QueueRow) {
    try {
      const thread = await bb.sdk.threads.get({threadId: entry.threadId, signal: AbortSignal.timeout(LOOKUP_TIMEOUT)});
      if (disposed || !held.has(entry.id)) return;
      // Idle can arrive before core commits the hold. Check again once the row exists.
      if (thread.status === 'idle') void recheck();
      if (thread.status === 'error' && isUnreportedChildHold(entry)) await reportParent(thread);
    } catch (error) {
      bb.log.warn(`Agent Hub recovery observation: ${String(error)}`);
    }
  }

  bb.events.on('thread.active', ({thread}) => { observations.delete(thread.id); });
  bb.events.on('thread.idle', ({thread}) => {
    observations.delete(thread.id);
    if (hydrating || hasHeld(thread.id)) void recheck();
  });
  bb.events.on('message.queued', ({entry}) => {
    if (hydrating) changedDuringStartup.add(entry.id);
    if (!isRecovery(entry)) {
      held.delete(entry.id);
      if (entry.payload.kind === 'retry' && hasHeld(entry.threadId)) void recheck();
      return;
    }
    held.set(entry.id, entry.threadId);
    void observeHold(entry);
  });
  for (const event of ['message.cancelled', 'message.dispatched'] as const) {
    bb.events.on(event, ({entry}) => {
      if (hydrating) changedDuringStartup.add(entry.id);
      held.delete(entry.id);
      if (entry.payload.kind === 'retry' && hasHeld(entry.threadId)) void recheck();
    });
  }
  for (const event of ['thread.archived', 'thread.deleted'] as const) {
    bb.events.on(event, ({thread}) => {
      observations.delete(thread.id);
      for (const [id, threadId] of held) {
        if (threadId === thread.id) held.delete(id);
      }
    });
  }

  const startup = Promise.resolve().then(() => bb.sdk.threads.queue.list({
    waitHolder: `plugin:${bb.pluginId}`,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT),
  })).then(rows => {
    const bookedHolds = new Map<string, QueueRow>();
    for (const row of rows) {
      if (!changedDuringStartup.has(row.id) && isRecovery(row)) {
        held.set(row.id, row.threadId);
        if (isUnreportedChildHold(row)) bookedHolds.set(row.threadId, row);
      }
    }
    for (const row of bookedHolds.values()) void observeHold(row);
    if (held.size) void recheck();
  }).catch(error => bb.log.warn(`Agent Hub recovery discovery: ${String(error)}`)).finally(() => {
    hydrating = false;
    changedDuringStartup.clear();
  });
  bb.onDispose(async () => {
    disposed = true;
    await startup;
    held.clear();
  });

  return async function decide(ctx: MessageDispatchHookContext) {
    const data = ctx.experimental_submission?.pluginId === bb.pluginId ? ctx.experimental_submission.data : null;
    const draft = !!data && typeof data === 'object' && !Array.isArray(data) && data.kind === 'draft';
    const rows = ctx.queuedMessages;
    if (draft || (rows[0] && holdsFor(rows[0], DRAFT_WAIT))) {
      return {action: 'wait', reason: DRAFT_WAIT} as const;
    }
    if (ctx.attempt !== 'start-turn' || ctx.thread.status !== 'error') return {action: 'proceed'} as const;
    const ownsAttempt = rows.length
      ? rows.every(row => row.originPluginId === bb.pluginId && row.payload.kind !== 'retry')
      : ctx.originPluginId === bb.pluginId;
    if (!ownsAttempt) return {action: 'proceed'} as const;

    const threadId = ctx.thread.id;
    const observation = observations.get(threadId) ?? {pending:0};
    observation.pending++;
    observations.set(threadId, observation);
    const queue = await listQueue(threadId).catch(() => null);
    const now = Date.now();
    if (observations.get(threadId) !== observation) {
      // A lifecycle event invalidated the queue snapshot. Recheck against the current thread.
      return {action: 'wait', reason: VERIFY_RETRY_WAIT, sendAt: now + LOOKUP_TIMEOUT} as const;
    }
    if (--observation.pending === 0) observations.delete(threadId);
    if (queue === null) return {action: 'wait', reason: VERIFY_RETRY_WAIT, sendAt: now + MIN_DELAY} as const;
    const retries = queue.filter(isBookedRetry);
    if (!retries.length) return {action: 'proceed'} as const;
    let nextRetry = Infinity;
    for (const row of retries) {
      if (row.sendAt != null && row.sendAt > now) nextRetry = Math.min(nextRetry, row.sendAt);
    }
    const oldest = rows.reduce((at, row) => Math.min(at, row.createdAt), now);
    const backoff = Math.min(MAX_DELAY, Math.max(MIN_DELAY, now - oldest));
    return {action: 'wait', reason: RECOVERY_WAIT, sendAt: Number.isFinite(nextRetry) ? nextRetry : now + backoff} as const;
  };
}
