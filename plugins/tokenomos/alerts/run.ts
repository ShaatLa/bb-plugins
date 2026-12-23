/** The IO of the long-running session alert: reads threads and context, stores latches and episodes, delivers. */
import type { PluginBbSdk, PluginLogger } from '@get-bb/plugin-sdk';
import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { currentContext } from '../store/context';
import { CRITERIA, RECENT_CALL_MS, detect, type Criterion, type Held, type Reading, type ThreadFacts, type Turn, type Wait } from './detect';
import { compose, composeForManager, type Message } from './message';

export type AlertSettings = { alertActiveMinutes: number; alertContextTokens: number; alertRecipient: string; alertTarget: string; language: string };
type Thread = Awaited<ReturnType<PluginBbSdk['threads']['list']>>[number];
type Target = 'owner' | 'manager';
/** Who was told and what; null when this attempt has nothing more to store. */
type Told = { recipient: Target; message: Message } | null;

const PAGE = 100;
const CONFIRM = 200;
/** For all the reads of one check together, so that it is over before the next one is due. */
const READ_PHASE_MS = 45_000;
const TURN_READS = 8;
const SEND_TIMEOUT_MS = 10_000;
/** For the reads that find a project's manager, together. */
const LOOKUP_TIMEOUT_MS = 10_000;
const TURN_EVENTS = ['turn/started', 'turn/completed', 'system/thread/interrupted'] as const;

const sent = z.object({ ok: z.literal(true), channels: z.array(z.enum(['web', 'desktop', 'mobile'])) });
const board = z.object({ project: z.object({ id: z.string() }).nullable() });
const managerSetting = z.object({ values: z.object({ manager: z.string().nullish() }) });

/** Only a 4xx answer proves that nothing was sent; a timeout (408) does not. */
function rejected(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}
/** Never empty: a stored error is also the mark that the warning was given. */
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)) || 'Unknown error';

export function createAlerts(o: { db: Database; sdk: PluginBbSdk; pluginId: string; log: PluginLogger; settings: { get(): Promise<AlertSettings> } }) {
  const { db, sdk, log } = o;
  /** Threads the alert still holds state for, present in bb or not. */
  const trackedIds = () => db.prepare(`SELECT thread_id FROM alert_latch UNION SELECT thread_id FROM alert_episode WHERE closed_at=0
    UNION SELECT thread_id FROM alert_wait`).pluck().all() as string[];

  /** The session of the manager of the thread's project; null when the owner has to be told instead. */
  async function findManager(threadId: string): Promise<string | null> {
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    try {
      const { project } = await sdk.plugins.callRpc({ pluginId: 'work-board', method: 'threadBoard', input: { threadId }, outputSchema: board, signal });
      if (!project) return null;
      const { values: { manager } } = await sdk.plugins.callRpc({ pluginId: 'work-board', method: 'config.get',
        input: { projectId: project.id, key: 'manager' }, outputSchema: managerSetting, signal });
      // A message about its own session would only add to the manager's context.
      if (!manager || manager === threadId) return null;
      const thread = await sdk.threads.get({ threadId: manager, signal });
      return thread.archivedAt === null && thread.deletedAt === null ? manager : null;
    } catch (error) {
      log.info(`Tokenomos alert for ${threadId}: no manager found: ${errorText(error)}`);
      return null;
    }
  }

  /** Where a signal goes, by the value of the `alertTarget` setting. */
  const deliverers: Record<Target, (alert: Pending, language: string) => Promise<Told>> = {
    async owner({ threadId, title, held }, language) {
      const message = compose(language, title, held);
      const { channels } = await sdk.plugins.callRpc({ pluginId: 'push-notifications', method: 'notifications.send',
        input: { ...message, threadId }, outputSchema: sent, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (!channels.length) throw new Error('No channel received the notification');
      return { recipient: 'owner', message };
    },
    async manager(alert, language) {
      const { episodeId, threadId, title, held } = alert;
      const manager = await findManager(threadId);
      // Nothing is sent that cannot be recorded: the next instance of the plugin would send it again.
      if (!db.open) return null;
      if (!manager) return deliverers.owner(alert, language);
      const message = composeForManager(threadId, title, held);
      // Stored before the call: it cannot be cancelled, and a retry would repeat a message that did arrive.
      db.prepare(`UPDATE alert_episode SET delivery='unconfirmed',recipient='manager',sent_title=?,sent_body=?,error='' WHERE id=?`)
        .run(message.title, message.body, episodeId);
      try {
        await sdk.threads.send({ threadId: manager, originPluginId: o.pluginId, mode: 'queue-if-active',
          input: [{ type: 'text', text: `${message.title}\n${message.body}`, mentions: [] }] });
      } catch (error) {
        if (!db.open) return null;
        if (!rejected(error)) {
          db.prepare('UPDATE alert_episode SET error=? WHERE id=?').run(errorText(error), episodeId);
          log.warn(`Tokenomos alert for ${threadId}: delivery to the manager is unconfirmed, not sent again: ${errorText(error)}`);
          return null;
        }
        log.info(`Tokenomos alert for ${threadId}: the manager message was rejected: ${errorText(error)}`);
        // An episode closed meanwhile is never retried.
        db.prepare(`UPDATE alert_episode SET delivery=CASE WHEN closed_at>0 THEN 'failed' ELSE 'pending' END,recipient='owner',sent_title='',sent_body='' WHERE id=?`)
          .run(episodeId);
        return deliverers.owner(alert, language);
      }
      return { recipient: 'manager', message };
    },
  };

  /** Every unarchived, undeleted thread, hidden ones included. Throws rather than return part of the list. */
  async function scan(signal: AbortSignal) {
    const threads = new Map<string, Thread>();
    for (let offset = 0; ; offset += PAGE) {
      const page = await sdk.threads.list({ archived: false, includeHidden: true, limit: PAGE, offset, signal });
      for (const thread of page) threads.set(thread.id, thread);
      if (page.length < PAGE) break;
    }
    // Paging by offset can miss a thread while the list changes: only an id the confirmation omits is gone.
    const missing = trackedIds().filter(id => !threads.has(id));
    for (let i = 0; i < missing.length; i += CONFIRM) {
      const found = await sdk.threads.list({ threadIds: missing.slice(i, i + CONFIRM), archived: false, includeHidden: true, limit: CONFIRM, signal });
      for (const thread of found) threads.set(thread.id, thread);
    }
    for (const thread of threads.values()) if (thread.archivedAt !== null || thread.deletedAt !== null) threads.delete(thread.id);
    return threads;
  }

  /** The turn an active thread is running: only when its latest turn event is a start. */
  async function openTurn(threadId: string, signal: AbortSignal): Promise<Turn | null> {
    const [event] = await sdk.threads.events.list({ threadId, types: TURN_EVENTS, order: 'desc', limit: '1', signal });
    return event?.type === 'turn/started' ? { seq: event.seq, startedAt: event.createdAt } : null;
  }

  /** A few reads at a time; any failure fails them all. */
  async function openTurns(threadIds: string[], signal: AbortSignal) {
    const turns = new Map<string, Turn | null>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(TURN_READS, threadIds.length) }, async () => {
      while (next < threadIds.length) { const id = threadIds[next++]!; turns.set(id, await openTurn(id, signal)); }
    }));
    return turns;
  }

  function context(threadId: string, threshold: number) {
    const current = threshold ? currentContext(db, threadId) : null;
    const resetAt = db.prepare(`SELECT MAX(at) FROM (SELECT at FROM context_cleared WHERE thread_id=?
      UNION ALL SELECT at FROM compactions WHERE thread_id=? AND after_known=1 AND after_tokens<?)`).pluck().get(threadId, threadId, threshold) as number | null;
    return { lastCallAt: current?.lastCallAt ?? null, contextTokens: current?.contextTokens ?? null, resetAt };
  }

  /** A signal to send now; `logId` is the journal record of each reason it carries. */
  type Pending = { episodeId: number; threadId: string; title: string; held: (Reading & { value: number; logId: number })[] };

  /** Applies one check to the store in a single transaction and returns the episodes still to be sent. */
  function record(now: number, settings: AlertSettings, threads: Map<string, Thread>, tracked: Set<string>, turns: Map<string, Turn | null>): Pending[] {
    const limits = { activeMinutes: settings.alertActiveMinutes, contextTokens: settings.alertContextTokens };
    const recipient = settings.alertRecipient;
    const recent = new Set(limits.contextTokens ? db.prepare(`SELECT DISTINCT thread_id FROM usage_raw WHERE ts>=? AND conv=''`)
      .pluck().all(now - RECENT_CALL_MS) as string[] : []);
    const ids = new Set(tracked);
    for (const thread of threads.values()) if (thread.status === 'active' || recent.has(thread.id)) ids.add(thread.id);
    const pending: Pending[] = [];
    const close = db.prepare(`UPDATE alert_episode SET closed_at=@now,
      delivered_at=CASE WHEN delivery='pending' THEN @now ELSE delivered_at END,
      recipient=CASE WHEN delivery='pending' AND @outcome='off' THEN 'off' ELSE recipient END,
      delivery=CASE WHEN delivery='pending' THEN @outcome ELSE delivery END WHERE id=@id`);

    for (const id of ids) {
      const thread = threads.get(id);
      const facts: ThreadFacts | null = thread ? { active: thread.status === 'active', waiting: thread.hasPendingInteraction,
        turn: turns.get(id) ?? null, ...context(id, limits.contextTokens) } : null;
      const latches: Held = {};
      for (const l of db.prepare('SELECT criterion,opened_at,run_seq FROM alert_latch WHERE thread_id=?').all(id) as { criterion: Criterion; opened_at: number; run_seq: number }[])
        latches[l.criterion] = { openedAt: l.opened_at, runSeq: l.run_seq };
      const stored = db.prepare('SELECT run_seq AS runSeq,waited_ms AS waitedMs,since FROM alert_wait WHERE thread_id=?').get(id) as Wait | undefined;
      let episodeId = db.prepare('SELECT id FROM alert_episode WHERE thread_id=? AND closed_at=0').pluck().get(id) as number | undefined;
      const d = detect({ now, limits, facts, latches, wait: stored ?? null, openEpisode: episodeId !== undefined });
      const title = thread ? thread.title || thread.titleFallback || id : id;

      if (d.wait === 'delete') db.prepare('DELETE FROM alert_wait WHERE thread_id=?').run(id);
      else if (d.wait !== 'keep') db.prepare(`INSERT INTO alert_wait(thread_id,run_seq,waited_ms,since) VALUES (?,?,?,?)
        ON CONFLICT(thread_id) DO UPDATE SET run_seq=excluded.run_seq,waited_ms=excluded.waited_ms,since=excluded.since`).run(id, d.wait.runSeq, d.wait.waitedMs, d.wait.since);
      for (const criterion of d.released) db.prepare('DELETE FROM alert_latch WHERE thread_id=? AND criterion=?').run(id, criterion);
      if (d.episode === 'close' || d.episode === 'replace') { close.run({ now, id: episodeId, outcome: recipient === 'off' ? 'off' : 'failed' }); episodeId = undefined; }
      if (d.episode === 'open' || d.episode === 'replace') episodeId = Number(db.prepare(`INSERT INTO alert_episode(thread_id,opened_at,delivery,recipient,delivered_at)
        VALUES (?,?,?,?,?)`).run(id, now, recipient === 'off' ? 'off' : 'pending', recipient, recipient === 'off' ? now : 0).lastInsertRowid);
      for (const opened of d.opened) {
        db.prepare('INSERT INTO alert_latch(thread_id,criterion,opened_at,run_seq,value) VALUES (?,?,?,?,?)').run(id, opened.criterion, now, opened.runSeq, opened.value);
        db.prepare('INSERT INTO alert_log(episode_id,at,thread_id,title,criterion,value,threshold) VALUES (?,?,?,?,?,?,?)')
          .run(episodeId, now, id, title, opened.criterion, opened.value, opened.threshold);
      }
      // The latch keeps the last value that could be read, for a retry made when it cannot.
      for (const h of d.held) if (h.value !== null) db.prepare('UPDATE alert_latch SET value=? WHERE thread_id=? AND criterion=?').run(h.value, id, h.criterion);

      if (episodeId === undefined || db.prepare('SELECT delivery FROM alert_episode WHERE id=?').pluck().get(episodeId) !== 'pending') continue;
      if (recipient === 'off') {
        db.prepare(`UPDATE alert_episode SET delivery='off',recipient=?,delivered_at=? WHERE id=?`).run(recipient, now, episodeId);
        continue;
      }
      // A retry sends what holds now, with the last known values.
      const held = d.held.map(h => ({ ...h,
        value: db.prepare('SELECT value FROM alert_latch WHERE thread_id=? AND criterion=?').pluck().get(id, h.criterion) as number,
        logId: db.prepare('SELECT MAX(id) FROM alert_log WHERE episode_id=? AND criterion=?').pluck().get(episodeId, h.criterion) as number }));
      held.sort((a, b) => CRITERIA.indexOf(a.criterion) - CRITERIA.indexOf(b.criterion));
      pending.push({ episodeId, threadId: id, title, held });
    }
    return pending;
  }

  /**
   * One signal. A success is stored whatever the episode became meanwhile, since its recipient got it; a failure
   * leaves the episode as it is, so one closed or switched to `off` meanwhile keeps that outcome.
   */
  async function send(alert: Pending, settings: AlertSettings) {
    const { episodeId, threadId, held } = alert;
    let told: Told;
    try {
      told = await deliverers[settings.alertTarget === 'manager' ? 'manager' : 'owner'](alert, settings.language);
    } catch (error) {
      if (!db.open) return;
      const text = errorText(error);
      db.transaction(() => {
        const episode = db.prepare('SELECT delivery,error FROM alert_episode WHERE id=?').get(episodeId) as { delivery: string; error: string } | undefined;
        if (!episode) return;
        // One warning per episode.
        if (!episode.error) log.warn(`Tokenomos alert for ${threadId} not delivered${episode.delivery === 'pending' ? ', will retry' : ''}: ${text}`);
        db.prepare('UPDATE alert_episode SET error=? WHERE id=?').run(text, episodeId);
      })();
      return;
    }
    if (!told || !db.open) return;
    const { recipient, message } = told;
    db.transaction(() => {
      db.prepare(`UPDATE alert_episode SET delivery='sent',recipient=?,sent_title=?,sent_body=?,error='',delivered_at=? WHERE id=?`)
        .run(recipient, message.title, message.body, Date.now(), episodeId);
      const mark = db.prepare('UPDATE alert_log SET in_push=1 WHERE id=?');
      for (const h of held) mark.run(h.logId);
    })();
  }

  /** Pushes in flight by episode: each has at most one. */
  const sending = new Map<number, Promise<void>>();
  let disposed = false;
  /** Starts a push without waiting for it, so that a slow channel does not delay the next check. */
  function dispatch(episode: Pending, settings: AlertSettings) {
    if (sending.has(episode.episodeId)) return;
    // Retention spares the records of a push for as long as it may be in flight.
    const carry = db.prepare('UPDATE alert_log SET carried_at=? WHERE id=?');
    for (const h of episode.held) carry.run(Date.now(), h.logId);
    sending.set(episode.episodeId, send(episode, settings)
      .catch(error => log.warn(`Tokenomos alert for ${episode.threadId}: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => sending.delete(episode.episodeId)));
  }

  async function once() {
    const settings = await o.settings.get();
    const signal = AbortSignal.timeout(READ_PHASE_MS);
    const threads = await scan(signal);
    const active = settings.alertActiveMinutes ? [...threads.values()].filter(t => t.status === 'active').map(t => t.id) : [];
    const turns = await openTurns(active, signal);
    // The reads take time: the switch and the target are the ones set now.
    const { alertRecipient, alertTarget } = await o.settings.get();
    const current = { ...settings, alertRecipient, alertTarget };
    if (disposed || !db.open) return; // The plugin was disposed while bb answered.
    const pending = db.transaction(() => record(Date.now(), current, threads, new Set(trackedIds()), turns))();
    for (const episode of pending) dispatch(episode, current);
  }

  let running = false;
  return {
    /** One check, without waiting for its pushes; a call while the previous one is still reading returns at once. */
    async check() {
      if (running || disposed) return;
      running = true;
      try { await once(); } finally { running = false; }
    },
    /** Starts no more pushes and lets those in flight store their result before the database closes. */
    async dispose() {
      disposed = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // No push outlives its own timeout; the bound covers a bb that ignores the abort signal.
      await Promise.race([Promise.all(sending.values()), new Promise<void>(resolve => { timer = setTimeout(resolve, SEND_TIMEOUT_MS); })]);
      clearTimeout(timer);
    },
  };
}

export type JournalEntry = {
  at: number; threadId: string; title: string; criterion: Criterion; value: number; threshold: number; inPush: boolean;
  episodeId: number; delivery: string | null; recipient: string | null; sentTitle: string | null; sentBody: string | null; error: string | null; deliveredAt: number | null;
};

/** The journal, newest first, each record with its episode's push outcome. */
export function journal(db: Database, limit: number): JournalEntry[] {
  return (db.prepare(`SELECT l.at,l.thread_id AS threadId,l.title,l.criterion,l.value,l.threshold,l.in_push AS inPush,l.episode_id AS episodeId,
    e.delivery,e.recipient,e.sent_title AS sentTitle,e.sent_body AS sentBody,e.error,e.delivered_at AS deliveredAt
    FROM alert_log l LEFT JOIN alert_episode e ON e.id=l.episode_id ORDER BY l.at DESC,l.id DESC LIMIT ?`).all(limit) as (Omit<JournalEntry, 'inPush'> & { inPush: number })[])
    .map(row => ({ ...row, inPush: !!row.inPush }));
}
