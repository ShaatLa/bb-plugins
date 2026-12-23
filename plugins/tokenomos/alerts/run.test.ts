import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from '../server';
import { MIGRATIONS } from '../store/schema';
import { prune } from '../store/prune';
import type { JournalEntry } from './run';

const MIN = 60_000, T0 = 1_800_000_000_000;

type Push = { pluginId: string; method: string; input: { title: string; body: string; threadId: string } };
type Lookup = 'threadBoard' | 'config.get' | 'threads.get';
type Sent = { threadId: string; mode: string; originPluginId: string; input: { type: string; text: string }[] };
type Fake = { status: 'active' | 'idle'; pending: boolean; title: string; archived?: boolean; deleted?: boolean; events: { type: string; seq: number; createdAt: number }[] };

const cleanups: (() => Promise<void>)[] = [];
/** A check does not wait for its pushes: lets the ones that can finish do so. */
const settled = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0); });
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); });

/** A bb with a few threads; `check(minute)` runs one scheduled check at that minute. */
function world() {
  const threads = new Map<string, Fake>();
  const pushes: Push[] = [];
  /** Messages sent to sessions. */
  const messages: Sent[] = [];
  /** Work Board and the manager's thread; `fail` breaks one lookup call, `hang` leaves it to its abort signal. */
  const manager = { project: 'board' as string | null, id: 'boss' as string | null, state: {} as { archivedAt?: number; deletedAt?: number },
    fail: null as Lookup | null, hang: null as Lookup | null, send: async () => {} };
  const lookup = async (call: Lookup, signal?: AbortSignal) => {
    if (manager.hang === call) await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('timed out'))));
    if (manager.fail === call) throw new Error(`${call} failed`);
  };
  const control = { send: async (): Promise<unknown> => ({ ok: true, channels: ['desktop'] }), failList: false, omit: new Set<string>(), list: async () => {}, read: async (_signal?: AbortSignal) => {} };
  let seq = 0;
  const entry = (id: string, t: Fake) => ({ ...makeThreadResponse({ id, title: t.title, status: t.status,
    archivedAt: t.archived ? 1 : null, deletedAt: t.deleted ? 1 : null }), hasPendingInteraction: t.pending });
  const host = createFakePluginHost({ pluginId: 'tokenomos', sdk: {
    threads: {
      list: async (args?: { threadIds?: readonly string[]; offset?: number; limit?: number }) => {
        await control.list();
        if (control.failList) throw new Error('page failed');
        const all = [...threads].filter(([, t]) => !t.archived && !t.deleted).map(([id, t]) => entry(id, t));
        if (args?.threadIds) return all.filter(t => args.threadIds!.includes(t.id));
        return all.filter(t => !control.omit.has(t.id)).slice(args?.offset ?? 0, (args?.offset ?? 0) + (args?.limit ?? all.length));
      },
      get: async (args: { threadId: string; signal?: AbortSignal }) => {
        await lookup('threads.get', args.signal);
        return makeThreadResponse({ id: args.threadId, ...manager.state });
      },
      send: async (args: Sent) => { messages.push(args); await manager.send(); return { delivery: 'sent' }; },
      events: { list: async (args: { threadId: string; types?: readonly string[]; signal?: AbortSignal }) => {
        const found = (threads.get(args.threadId)?.events ?? []).filter(e => args.types!.includes(e.type)).slice(-1);
        await control.read(args.signal);
        return found;
      } },
    },
    plugins: { callRpc: async (args: { pluginId: string; method: Lookup; signal?: AbortSignal }) => {
      if (args.pluginId !== 'work-board') { pushes.push(args as unknown as Push); return control.send(); }
      await lookup(args.method, args.signal);
      return args.method === 'threadBoard' ? { project: manager.project ? { id: manager.project } : null } : { values: { manager: manager.id } };
    } },
  } as never });
  const w = { harness: host.harness, bb: host.bb, pushes, messages, manager, control, threads };
  plugin(host.bb);
  cleanups.push(() => w.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  const at = (minute: number) => T0 + minute * MIN;
  const thread = (id: string) => {
    if (!threads.has(id)) {
      threads.set(id, { status: 'idle', pending: false, title: `Session ${id}`, events: [] });
      db.prepare(`INSERT INTO threads(id,provider_id) VALUES (?,'claude-code')`).run(id);
    }
    return threads.get(id)!;
  };
  /** Pushes started from now on stay in flight until the returned call settles them all. */
  const block = () => {
    const waiting: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
    control.send = () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); });
    return async (error?: Error) => {
      for (const push of waiting.splice(0)) error ? push.reject(error) : push.resolve({ ok: true, channels: ['desktop'] });
      await settled();
    };
  };
  return Object.assign(w, {
    db, thread, block,
    warnings: () => w.harness.logEntries.filter(e => e.level === 'warn').map(e => e.message),
    start(id: string, minute: number) { const t = thread(id); t.status = 'active'; t.events.push({ type: 'turn/started', seq: ++seq, createdAt: at(minute) }); },
    finish(id: string, minute: number) { const t = thread(id); t.status = 'idle'; t.events.push({ type: 'turn/completed', seq: ++seq, createdAt: at(minute) }); },
    call(id: string, tokens: number, minute: number) {
      thread(id);
      db.prepare(`INSERT INTO usage_raw(key,ts,thread_id,provider,prompt_tokens) VALUES (?,?,?,'claude-code',?)`).run(`call-${++seq}`, at(minute), id, tokens);
    },
    compact(id: string, after: number | null, minute: number) {
      db.prepare('INSERT INTO compactions(id,thread_id,at,after_tokens,after_known) VALUES (?,?,?,?,?)').run(`compaction-${++seq}`, id, at(minute), after ?? 0, after === null ? 0 : 1);
    },
    clear(id: string, minute: number) { db.prepare('INSERT OR REPLACE INTO context_cleared(thread_id,at) VALUES (?,?)').run(id, at(minute)); },
    async check(minute: number) { vi.setSystemTime(at(minute)); await w.harness.behavior.runSchedule('alerts'); await settled(); },
    async journal() { return JSON.parse((await w.harness.behavior.runCli(['alerts', '--json', '--limit', '100'])).stdout!) as JournalEntry[]; },
    episodes() { return db.prepare('SELECT delivery,closed_at>0 AS closed FROM alert_episode ORDER BY id').all() as { delivery: string; closed: number }[]; },
    latches() { return db.prepare('SELECT criterion FROM alert_latch ORDER BY criterion').pluck().all() as string[]; },
  });
}

describe('long turn', () => {
  it('signals once at the threshold, with the link, reason, value and limit', async () => {
    const w = world();
    w.start('a', 0); // no usage rows at all: a turn hanging on one long command
    await w.check(89);
    expect(w.pushes).toEqual([]);
    await w.check(90);
    expect(w.pushes).toHaveLength(1);
    expect(w.pushes[0]).toMatchObject({ pluginId: 'push-notifications', method: 'notifications.send',
      input: { title: 'Long turn: Session a', body: 'Turn has run 90 min (limit 90).', threadId: 'a' } });
    for (const minute of [91, 92, 200]) await w.check(minute);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining({ threadId: 'a', criterion: 'duration', value: 90, threshold: 90, inPush: true, delivery: 'sent', recipient: 'owner' })]);
  });

  it('sees a turn that was already running at the first check, and writes in the plugin language', async () => {
    const w = world();
    await w.harness.behavior.setSettings({ language: 'ru', alertActiveMinutes: 30 });
    w.start('a', -200);
    await w.check(0);
    expect(w.pushes[0]!.input).toMatchObject({ title: 'Долгий ход: Session a', body: 'Ход идёт 200 мин (порог 30).' });
  });

  it('ignores an active follow-up whose start is not recorded yet', async () => {
    const w = world();
    w.start('a', 0); w.finish('a', 100);
    w.thread('a').status = 'active';
    await w.check(200);
    expect(w.pushes).toEqual([]);
    expect(await w.journal()).toEqual([]);
  });

  it('does not count the time spent waiting for the owner', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(85);
    w.thread('a').pending = true;
    await w.check(86); await w.check(95);
    w.thread('a').pending = false;
    await w.check(101); // 15 minutes of waiting
    await w.check(104);
    expect(w.pushes).toEqual([]);
    await w.check(105);
    expect(w.pushes[0]!.input.body).toBe('Turn has run 90 min (limit 90).');
  });

  it('neither opens nor releases while the owner is awaited', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(90);
    w.thread('a').pending = true;
    await w.check(91); await w.check(300);
    expect(w.latches()).toEqual(['duration']);
    w.thread('a').pending = false;
    await w.check(301);
    expect(w.latches()).toEqual(['duration']);
    expect(w.pushes).toHaveLength(1);
  });

  it('releases on a new run between checks and signals the next long one', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(90);
    w.finish('a', 91); w.start('a', 95);
    await w.check(96);
    expect(w.latches()).toEqual([]);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 1 }]);
    await w.check(185);
    expect(w.pushes).toHaveLength(2);
  });

  it('starts a new episode when the next run is already long at the same check', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(90);
    w.finish('a', 91); w.start('a', 95);
    await w.check(200);
    expect(w.pushes).toHaveLength(2);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 1 }, { delivery: 'sent', closed: 0 }]);
  });

  it('is off at 0', async () => {
    const w = world();
    await w.harness.behavior.setSettings({ alertActiveMinutes: 0, alertContextTokens: 0 });
    w.start('a', 0); w.call('a', 1_000_000, 499);
    await w.check(500);
    expect(w.pushes).toEqual([]);
    expect(w.latches()).toEqual([]);
  });

  it('releases the latches when a criterion is switched off', async () => {
    const w = world();
    w.start('a', 0); w.call('a', 500_000, 89);
    await w.check(90);
    expect(w.latches()).toEqual(['context', 'duration']);
    await w.harness.behavior.setSettings({ alertActiveMinutes: 0, alertContextTokens: 0 });
    await w.check(91);
    expect(w.latches()).toEqual([]);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 1 }]);
  });
});

describe('large context', () => {
  it('signals at the threshold and not below it', async () => {
    const w = world();
    w.call('a', 399_999, 0); w.call('b', 400_000, 0); w.call('c', 420_000, 0);
    await w.check(1);
    expect(w.pushes.map(p => p.input.threadId).sort()).toEqual(['b', 'c']);
    expect(w.pushes.find(p => p.input.threadId === 'c')!.input).toMatchObject({ title: 'Large context: Session c', body: 'Context 420k tokens (limit 400k).' });
  });

  it('ignores an idle session without a recent call, but not an active one', async () => {
    const w = world();
    w.call('a', 500_000, -20);
    w.call('b', 500_000, -20); w.start('b', 0);
    await w.check(1);
    expect(w.pushes.map(p => p.input.threadId)).toEqual(['b']);
  });

  it('keeps its latch while idle and while the context is unknown, and releases after a compaction', async () => {
    const w = world();
    w.call('a', 500_000, 0);
    await w.check(1);
    await w.check(120);
    expect(w.latches()).toEqual(['context']);
    w.compact('a', null, 121); // after_tokens unknown
    await w.check(122);
    expect(w.latches()).toEqual(['context']);
    w.compact('a', 50_000, 123);
    await w.check(124);
    expect(w.latches()).toEqual([]);
    expect(w.pushes).toHaveLength(1);
  });

  it('releases and latches again on a clear followed by a high reading', async () => {
    const w = world();
    w.call('a', 500_000, 0);
    await w.check(1);
    w.clear('a', 2); w.call('a', 450_000, 3);
    await w.check(4);
    expect(w.pushes).toHaveLength(2);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 1 }, { delivery: 'sent', closed: 0 }]);
    await w.check(5);
    expect(w.pushes).toHaveLength(2);
  });
});

describe('episodes', () => {
  it('sends two reasons of one check in one notification', async () => {
    const w = world();
    w.start('a', 0); w.call('a', 500_000, 89);
    await w.check(90);
    expect(w.pushes).toHaveLength(1);
    expect(w.pushes[0]!.input).toMatchObject({ title: 'Long turn and large context: Session a', body: 'Turn has run 90 min (limit 90). Context 500k tokens (limit 400k).' });
    expect((await w.journal()).map(e => [e.criterion, e.inPush])).toEqual(expect.arrayContaining([['duration', true], ['context', true]]));
  });

  it('journals a reason that starts during a reported episode and sends nothing more', async () => {
    const w = world();
    w.start('a', 0); w.call('a', 500_000, 0);
    await w.check(1);
    await w.check(90);
    expect(w.pushes).toHaveLength(1);
    expect((await w.journal()).map(e => [e.criterion, e.inPush, e.delivery])).toEqual([['duration', false, 'sent'], ['context', true, 'sent']]);
    w.finish('a', 91); // the context latch holds, so the episode stays open
    w.start('a', 92);
    await w.check(200);
    expect(w.pushes).toHaveLength(1);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 0 }]);
  });

  it('retries a pending episode with what holds at that moment', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    w.call('a', 500_000, 90);
    await w.check(91);
    expect(w.pushes[1]!.input.title).toBe('Long turn and large context: Session a');
    w.finish('a', 92);
    w.control.send = async () => ({ ok: true, channels: ['mobile'] });
    await w.check(93);
    expect(w.pushes[2]!.input).toMatchObject({ title: 'Large context: Session a', body: 'Context 500k tokens (limit 400k).' });
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 0 }]);
    const journal = await w.journal();
    expect(journal.map(e => [e.criterion, e.inPush])).toEqual([['context', true], ['duration', false]]);
    expect(journal[0]).toMatchObject({ sentTitle: 'Large context: Session a', sentBody: 'Context 500k tokens (limit 400k).', error: '', deliveredAt: T0 + 93 * MIN });
    await w.check(94);
    expect(w.pushes).toHaveLength(3);
  });

  it('keeps a failed or undelivered signal pending with one warning, then closes it as failed', async () => {
    const w = world();
    w.control.send = async () => ({ ok: true, channels: [] });
    w.start('a', 0);
    await w.check(90); await w.check(91);
    expect(w.pushes).toHaveLength(2);
    expect(w.episodes()).toEqual([{ delivery: 'pending', closed: 0 }]);
    expect(w.harness.logEntries.filter(e => e.level === 'warn')).toHaveLength(1);
    w.finish('a', 92);
    await w.check(93);
    expect(w.episodes()).toEqual([{ delivery: 'failed', closed: 1 }]);
    expect(await w.journal()).toEqual([expect.objectContaining({ inPush: false, delivery: 'failed' })]);
  });

  it('only journals when the recipient is off, also when switched while pending, and does not resend', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    await w.harness.behavior.setSettings({ alertRecipient: 'off' });
    w.control.send = async () => ({ ok: true, channels: ['desktop'] });
    await w.check(91);
    expect(w.episodes()).toEqual([{ delivery: 'off', closed: 0 }]);
    w.start('b', 0);
    await w.check(92);
    expect(w.episodes()).toEqual([{ delivery: 'off', closed: 0 }, { delivery: 'off', closed: 0 }]);
    await w.harness.behavior.setSettings({ alertRecipient: 'owner' });
    await w.check(93);
    expect(w.pushes).toHaveLength(1);
    expect((await w.journal()).map(e => e.threadId)).toEqual(['b', 'a']);
  });

  it('sends nothing again after a restart on the same database', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(90);
    w.harness = (await w.harness.lifecycle.reload(plugin)).harness;
    await w.check(91);
    expect(w.pushes).toHaveLength(1);
  });
});

describe('a check', () => {
  it('keeps the latch of a live thread the scan omits, and releases an archived or deleted one', async () => {
    const w = world();
    w.start('a', 0); w.start('b', 0); w.start('c', 0);
    await w.check(90);
    w.control.omit.add('a');
    w.thread('b').archived = true;
    w.thread('c').deleted = true;
    await w.check(91);
    expect(w.db.prepare('SELECT thread_id FROM alert_latch').pluck().all()).toEqual(['a']);
    expect(w.pushes).toHaveLength(3);
  });

  it('reads every page of the thread list', async () => {
    const w = world();
    for (let i = 0; i < 150; i++) w.thread(`idle-${i}`);
    w.start('last', 0);
    await w.check(90);
    expect(w.pushes.map(p => p.input.threadId)).toEqual(['last']);
  });

  it('changes nothing when a page fails', async () => {
    const w = world();
    w.start('a', 0);
    await w.check(90);
    w.finish('a', 91);
    w.control.failList = true;
    await w.check(92).catch(() => {});
    expect(w.latches()).toEqual(['duration']);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 0 }]);
  });

  it('that overlaps one still reading returns at once', async () => {
    const w = world();
    let release = () => {};
    w.control.list = () => new Promise<void>(resolve => { release = resolve; });
    w.start('a', 0);
    const first = w.check(90);
    await settled();
    w.control.list = async () => {};
    await w.check(91);
    expect(w.pushes).toEqual([]);
    release();
    await first;
    expect(w.pushes).toHaveLength(1);
  });
});

describe('slow reads', () => {
  it('are made together, so a turn that ends after the next tick is still signaled', async () => {
    const w = world();
    const waiting: (() => void)[] = [];
    w.control.read = () => new Promise<void>(resolve => { waiting.push(resolve); });
    w.start('a', 0); w.start('b', 0); w.start('c', 0);
    const slow = w.check(90);
    await settled();
    expect(waiting).toHaveLength(3);
    await w.check(91); // skipped: the reads are still open
    w.finish('c', 91.5);
    for (const answer of waiting) answer();
    await slow;
    expect(w.pushes.map(p => p.input.threadId).sort()).toEqual(['a', 'b', 'c']);
  });

  it('are bounded in number', async () => {
    const w = world();
    const waiting: (() => void)[] = [];
    w.control.read = () => new Promise<void>(resolve => { waiting.push(resolve); });
    for (let i = 0; i < 20; i++) w.start(`t${i}`, 0);
    const slow = w.check(90);
    await settled();
    expect(waiting).toHaveLength(8);
    w.control.read = async () => {};
    for (const answer of waiting) answer();
    await slow;
    expect(w.pushes).toHaveLength(20);
  });

  it('share one deadline, and past it the check changes nothing', async () => {
    const w = world();
    w.start('a', 0); w.start('b', 0);
    await w.check(90);
    w.finish('a', 91);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const signals: (AbortSignal | undefined)[] = [];
    w.control.read = signal => new Promise<void>((_resolve, reject) => { signals.push(signal); signal!.addEventListener('abort', () => reject(new Error('timed out'))); });
    w.start('c', 0);
    const slow = w.check(92).catch(() => {});
    await settled();
    expect(signals).toEqual([deadline.signal, deadline.signal]);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(45_000);
    deadline.abort();
    await slow;
    timeout.mockRestore();
    expect(w.latches()).toEqual(['duration', 'duration']);
    expect(w.pushes).toHaveLength(2);
  });

  it('are followed by the recipient set now, not the one set before them', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    let release = () => {};
    w.control.list = () => new Promise<void>(resolve => { release = resolve; });
    const slow = w.check(91);
    await settled();
    w.control.list = async () => {};
    await w.harness.behavior.setSettings({ alertRecipient: 'off' });
    release();
    await slow;
    expect(w.pushes).toHaveLength(1);
    expect(w.episodes()).toEqual([{ delivery: 'off', closed: 0 }]);
  });
});

describe('a push in flight', () => {
  it('does not stop the next check from signaling another session, and is not started twice', async () => {
    const w = world();
    const finish = w.block();
    w.start('a', 0); w.start('b', 0); w.start('c', 1);
    await w.check(90);
    expect(w.pushes.map(p => p.input.threadId).sort()).toEqual(['a', 'b']);
    await w.check(91);
    expect(w.pushes.map(p => p.input.threadId).sort()).toEqual(['a', 'b', 'c']);
    expect((await w.journal()).map(e => e.threadId)).toContain('c');
    await w.check(92);
    expect(w.pushes).toHaveLength(3);
    await finish();
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 0 }, { delivery: 'sent', closed: 0 }, { delivery: 'sent', closed: 0 }]);
  });

  const sentRecord = { delivery: 'sent', recipient: 'owner', inPush: true, sentTitle: 'Long turn: Session a', sentBody: 'Turn has run 90 min (limit 90).', error: '' };
  const meanwhile = {
    closed: async (w: ReturnType<typeof world>) => { w.finish('a', 90); },
    'switched off': async (w: ReturnType<typeof world>) => { await w.harness.behavior.setSettings({ alertRecipient: 'off' }); },
  };

  it.each(['closed', 'switched off'] as const)('that succeeds after its episode was %s is journaled as sent', async change => {
    const w = world();
    const finish = w.block();
    w.start('a', 0);
    await w.check(90);
    await meanwhile[change](w);
    await w.check(91);
    await finish();
    await w.check(92);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining(sentRecord)]);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: change === 'closed' ? 1 : 0 }]);
  });

  it.each([['closed', 'failed', 'owner'], ['switched off', 'off', 'off']] as const)('that fails after its episode was %s leaves it %s, with one warning', async (change, delivery, recipient) => {
    const w = world();
    const finish = w.block();
    w.start('a', 0);
    await w.check(90);
    await meanwhile[change](w);
    await w.check(91);
    await finish(new Error('late'));
    await w.check(92);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery, recipient, inPush: false, sentTitle: '', error: 'late' })]);
    expect(w.warnings()).toEqual(['Tokenomos alert for a not delivered: late']);
  });

  it('marks the records it carried, not ones journaled while it was in flight', async () => {
    const w = world();
    const finish = w.block();
    w.start('a', 0); w.call('a', 500_000, 89);
    await w.check(90);
    w.finish('a', 90); w.start('a', 90);
    await w.check(200); // the context latch holds, so the new long turn joins the episode
    await finish();
    expect((await w.journal()).map(e => [e.criterion, e.value, e.inPush])).toEqual([['duration', 110, false], ['context', 500_000, true], ['duration', 90, true]]);
  });
});

describe('a stopping plugin', () => {
  it('waits for a push in flight, so that it is journaled and not sent again', async () => {
    const w = world();
    const finish = w.block();
    w.start('a', 0);
    await w.check(90);
    const reloading = w.harness.lifecycle.reload(plugin);
    await settled();
    await finish();
    w.harness = (await reloading).harness;
    await w.check(91);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', inPush: true })]);
  });

  it('starts no push for a check that was still reading', async () => {
    const w = world();
    const finish = w.block();
    w.start('a', 0);
    await w.check(90);
    w.start('b', 0);
    let release = () => {};
    w.control.list = () => new Promise<void>(resolve => { release = resolve; });
    const reading = w.check(91);
    await settled();
    w.control.list = async () => {};
    const reloading = w.harness.lifecycle.reload(plugin);
    await settled();
    release();
    await reading;
    expect(w.pushes).toHaveLength(1);
    await finish();
    w.harness = (await reloading).harness;
  });
});

describe('a pending signal', () => {
  it('retries with the last known context after the journal and usage retention passed', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.call('a', 420_000, 0);
    await w.check(1);
    w.call('a', 450_000, 2);
    await w.check(3);
    prune(w.db, { rawRetentionDays: 30, rollupRetentionDays: 200, now: T0 + 300 * 86_400_000 });
    w.control.send = async () => ({ ok: true, channels: ['desktop'] });
    await w.check(4);
    expect(w.pushes.at(-1)!.input.body).toBe('Context 450k tokens (limit 400k).');
    expect(await w.journal()).toEqual([expect.objectContaining({ criterion: 'context', delivery: 'sent', inPush: true })]);
  });

  it('keeps a superseded record through a prune while a push carries it', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0); w.call('a', 500_000, 89);
    await w.check(90);
    const late = 201 * 24 * 60;
    const finish = w.block();
    await w.check(late);
    w.clear('a', late + 0.05); w.call('a', 450_000, late + 0.06);
    await w.check(late + 0.1); // the duration latch holds, so the new context record joins the episode
    prune(w.db, { rawRetentionDays: 30, rollupRetentionDays: 200, now: T0 + (late + 0.15) * MIN });
    await finish();
    expect((await w.journal()).map(e => [e.criterion, e.value, e.inPush])).toEqual([['context', 450_000, false], ['context', 500_000, true], ['duration', 90, true]]);
  });

  it('keeps past retention only the records a retry would carry', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0); w.call('a', 500_000, 89);
    await w.check(90);
    w.finish('a', 91); w.start('a', 92);
    await w.check(200); // a second long turn: the first duration record is replaced
    w.finish('a', 201);
    await w.check(202); // and the second one released
    prune(w.db, { rawRetentionDays: 30, rollupRetentionDays: 200, now: T0 + 300 * 24 * 60 * MIN });
    expect((await w.journal()).map(e => [e.criterion, e.delivery])).toEqual([['context', 'pending']]);
  });

  it.each([['an error without a message', new Error()], ['an empty string', '']])('warns once when the send throws %s, also after a restart', async (_name, thrown) => {
    const w = world();
    w.control.send = async () => { throw thrown; };
    w.start('a', 0);
    await w.check(90); await w.check(91); await w.check(92);
    expect(w.warnings()).toEqual(['Tokenomos alert for a not delivered, will retry: Unknown error']);
    w.harness = (await w.harness.lifecycle.reload(plugin)).harness;
    await w.check(93);
    expect(w.pushes).toHaveLength(4);
    expect(w.warnings()).toEqual([]);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'pending', error: 'Unknown error' })]);
  });

  it('keeps the records of a push in flight through a prune after its episode closed', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    const late = 201 * 24 * 60;
    const finish = w.block();
    await w.check(late);
    w.finish('a', late);
    await w.check(late + 0.1);
    prune(w.db, { rawRetentionDays: 30, rollupRetentionDays: 200, now: T0 + (late + 0.15) * MIN });
    await finish();
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', inPush: true })]);
  });

  it('records off as the recipient when it is switched off and its last reason ends in one check', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    await w.harness.behavior.setSettings({ alertRecipient: 'off' });
    w.finish('a', 90);
    await w.check(91);
    expect(w.episodes()).toEqual([{ delivery: 'off', closed: 1 }]);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'off', recipient: 'off' })]);
  });
});

describe('the project manager as the target', () => {
  const toManager = async (w: ReturnType<typeof world>) => { await w.harness.behavior.setSettings({ alertTarget: 'manager' }); w.start('a', 0); };
  const rejection = (status: number) => async () => { throw Object.assign(new Error(`refused ${status}`), { status }); };

  it('gets one queued message per episode with the link, reason and value, and the owner no push', async () => {
    const w = world();
    await w.harness.behavior.setSettings({ language: 'ru' });
    await toManager(w);
    for (const minute of [90, 91, 200]) await w.check(minute);
    const text = '[tokenomos] Long session: Session a\n@thread:a\nTurn has run 90 min (limit 90).';
    expect(w.messages).toEqual([{ threadId: 'boss', originPluginId: 'tokenomos', mode: 'queue-if-active', input: [{ type: 'text', text, mentions: [] }] }]);
    expect(w.pushes).toEqual([]);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', recipient: 'manager', inPush: true,
      sentTitle: '[tokenomos] Long session: Session a', sentBody: '@thread:a\nTurn has run 90 min (limit 90).' })]);
    expect((await w.harness.behavior.runCli(['alerts'])).stdout).toContain('; message sent to manager, this reason included');
  });

  it.each([
    ['the project has no board', (w: ReturnType<typeof world>) => { w.manager.project = null; }],
    ['the project has no manager', (w: ReturnType<typeof world>) => { w.manager.id = null; }],
    ['the manager is archived', (w: ReturnType<typeof world>) => { w.manager.state = { archivedAt: 1 }; }],
    ['the manager is deleted', (w: ReturnType<typeof world>) => { w.manager.state = { deletedAt: 1 }; }],
    ['the long session is the manager', (w: ReturnType<typeof world>) => { w.manager.id = 'a'; }],
    ['the board lookup fails', (w: ReturnType<typeof world>) => { w.manager.fail = 'threadBoard'; }],
    ['the setting lookup fails', (w: ReturnType<typeof world>) => { w.manager.fail = 'config.get'; }],
    ['the manager thread lookup fails', (w: ReturnType<typeof world>) => { w.manager.fail = 'threads.get'; }],
  ])('tells the owner when %s', async (_name, arrange) => {
    const w = world();
    arrange(w);
    await toManager(w);
    await w.check(90);
    expect(w.messages).toEqual([]);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', recipient: 'owner', sentTitle: 'Long turn: Session a' })]);
    expect((await w.harness.behavior.runCli(['alerts'])).stdout).toContain('; push sent to owner, this reason included');
  });

  it.each(['threadBoard', 'config.get', 'threads.get'] as const)('tells the owner when %s times out', async call => {
    const w = world();
    w.manager.hang = call;
    await toManager(w);
    const deadline = new AbortController();
    const real = AbortSignal.timeout.bind(AbortSignal);
    let lookups = 0;
    // The first 10 s deadline is the lookup's; the push takes its own.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (ms === 10_000 && !lookups++ ? deadline.signal : real(ms)));
    await w.check(90);
    expect(w.pushes).toEqual([]);
    deadline.abort();
    await settled();
    timeout.mockRestore();
    expect(w.messages).toEqual([]);
    expect(w.pushes).toHaveLength(1);
    expect(w.episodes()).toEqual([{ delivery: 'sent', closed: 0 }]);
  });

  it('tells the owner when bb rejects the message', async () => {
    const w = world();
    w.manager.send = rejection(404);
    await toManager(w);
    await w.check(90); await w.check(91);
    expect(w.messages).toHaveLength(1);
    expect(w.pushes).toHaveLength(1);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', recipient: 'owner', sentTitle: 'Long turn: Session a' })]);
  });

  it('sends one message when it settles after several checks', async () => {
    const w = world();
    let resolve = () => {};
    w.manager.send = () => new Promise<void>(done => { resolve = done; });
    await toManager(w);
    for (const minute of [90, 91, 92, 200]) await w.check(minute);
    expect(w.episodes()).toEqual([{ delivery: 'unconfirmed', closed: 0 }]);
    resolve();
    await settled();
    await w.check(201);
    expect(w.messages).toHaveLength(1);
    expect(w.pushes).toEqual([]);
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', recipient: 'manager' })]);
  });

  it.each([['no status', async () => { throw new Error('socket hang up'); }], ['408', rejection(408)], ['500', rejection(500)]])(
    'never sends again after an error with %s, also after a restart', async (_name, send) => {
      const w = world();
      w.manager.send = send;
      await toManager(w);
      await w.check(90); await w.check(91);
      expect(w.warnings()).toEqual([expect.stringContaining('delivery to the manager is unconfirmed')]);
      w.harness = (await w.harness.lifecycle.reload(plugin)).harness;
      await w.check(92);
      w.finish('a', 93);
      await w.check(94);
      expect(w.messages).toHaveLength(1);
      expect(w.pushes).toEqual([]);
      expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'unconfirmed', recipient: 'manager', inPush: false })]);
      expect((await w.harness.behavior.runCli(['alerts'])).stdout).toMatch(/; message unconfirmed to manager$/);
    });

  it.each([
    ['the lookup finds nobody', (w: ReturnType<typeof world>) => { w.manager.id = null; }],
    ['the message is rejected', (w: ReturnType<typeof world>) => { w.manager.send = rejection(400); }],
  ])('keeps the signal pending when %s and the push fails, and retries with the target set then', async (_name, arrange) => {
    const w = world();
    arrange(w);
    w.control.send = async () => { throw new Error('offline'); };
    await toManager(w);
    await w.check(90);
    expect(w.episodes()).toEqual([{ delivery: 'pending', closed: 0 }]);
    w.manager.id = 'boss';
    w.manager.send = async () => {};
    await w.check(91);
    expect(w.messages.at(-1)!.threadId).toBe('boss');
    expect(await w.journal()).toEqual([expect.objectContaining({ delivery: 'sent', recipient: 'manager', error: '' })]);
  });

  it('marks a closed episode failed when a late rejection meets a failing push', async () => {
    const w = world();
    let reject = (_error: Error) => {};
    w.manager.send = () => new Promise<void>((_done, fail) => { reject = fail; });
    w.control.send = async () => { throw new Error('offline'); };
    await toManager(w);
    await w.check(90);
    w.finish('a', 91);
    await w.check(92);
    reject(Object.assign(new Error('refused'), { status: 404 }));
    await settled();
    expect(w.episodes()).toEqual([{ delivery: 'failed', closed: 1 }]);
  });

  it('is not told while the switch is off, and stays picked when it is switched on again', async () => {
    const w = world();
    await w.harness.behavior.setSettings({ alertRecipient: 'off' });
    await toManager(w);
    await w.check(90);
    expect([w.messages, w.pushes]).toEqual([[], []]);
    await w.harness.behavior.setSettings({ alertRecipient: 'owner' });
    w.start('b', 0);
    await w.check(91);
    expect(w.messages).toHaveLength(1);
    expect(w.pushes).toEqual([]);
  });

  it('is replaced by the target set after the reads', async () => {
    const w = world();
    w.control.send = async () => { throw new Error('offline'); };
    w.start('a', 0);
    await w.check(90);
    let release = () => {};
    w.control.list = () => new Promise<void>(resolve => { release = resolve; });
    const slow = w.check(91);
    await settled();
    w.control.list = async () => {};
    await w.harness.behavior.setSettings({ alertTarget: 'manager' });
    release();
    await slow;
    await settled();
    expect(w.messages).toHaveLength(1);
    expect(w.pushes).toHaveLength(1);
  });
});

it('prints the journal newest first', async () => {
  const w = world();
  expect((await w.harness.behavior.runCli(['alerts'])).stdout).toBe('No alerts yet.');
  w.start('a', 0); w.call('b', 500_000, 89);
  await w.check(90);
  w.start('c', 0);
  await w.check(91);
  const lines = (await w.harness.behavior.runCli(['alerts'])).stdout!.split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe('2027-01-15 09:31 UTC  c  Session c: turn running 91 min (limit 90); push sent to owner, this reason included');
  expect((await w.harness.behavior.runCli(['alerts', '--limit', '1'])).stdout).toBe(lines[0]);
});

it('adds its tables to an existing database and prunes them with the rollups', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'tokenomos' });
  cleanups.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const before = MIGRATIONS.findIndex(sql => sql.includes('alert_latch'));
  bb.storage.migrate(db, MIGRATIONS.slice(0, before));
  db.prepare(`INSERT INTO threads(id) VALUES ('kept')`).run();
  bb.storage.migrate(db, MIGRATIONS);
  expect(db.prepare('SELECT id FROM threads').pluck().all()).toEqual(['kept']);

  const DAY = 86_400_000, now = 1_000 * DAY;
  const episode = db.prepare(`INSERT INTO alert_episode(id,thread_id,opened_at,closed_at,delivery) VALUES (?,'t',?,?,'sent')`);
  const record = db.prepare(`INSERT INTO alert_log(episode_id,at,thread_id,criterion,value,threshold) VALUES (?,?,'t','context',1,1)`);
  for (const [id, at, closed] of [[1, now - 201 * DAY, now - 201 * DAY], [2, now - DAY, now - DAY], [3, now - 201 * DAY, 0], [4, now - 201 * DAY, 0]] as const) { episode.run(id, at, closed); record.run(id, at); }
  db.prepare(`UPDATE alert_episode SET delivery='pending' WHERE id=4`).run();
  db.prepare(`INSERT INTO alert_latch(thread_id,criterion,opened_at) VALUES ('t','context',0)`).run(); // held by episode 4
  expect(prune(db, { rawRetentionDays: 30, rollupRetentionDays: 200, now })).toBe(3);
  expect(db.prepare('SELECT id FROM alert_episode ORDER BY id').pluck().all()).toEqual([2, 3, 4]);
  expect(db.prepare('SELECT episode_id FROM alert_log ORDER BY episode_id').pluck().all()).toEqual([2, 4]);
});
