import { afterEach, describe, expect, it } from 'vitest';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type Database from 'better-sqlite3';
import plugin from './server';
import { createDriver } from './driver';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

async function setup(list: (args: any) => unknown[] = () => [], events: (args: any) => unknown[] = () => []) {
  const host = createFakePluginHost({ pluginId: 'agent-hub', sdk: { threads: { list: async (args: any) => list(args), get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: 'p' }), events: { list: async (args: any) => events(args) }, markRead: async () => ({ ok: true as const }), markUnread: async () => ({ ok: true as const }) }, projects: { list: async () => [] } } as any });
  plugin(host.bb); cleanup.push(() => host.harness.lifecycle.dispose());
  // Let the start-up work finish, so it is not counted with a call.
  await new Promise(resolve => setImmediate(resolve));
  const db = host.bb.storage.database() as Database.Database;
  const rpc = (method: string, input: unknown = {}) => host.harness.behavior.callRpc(method as any, input) as Promise<any>;
  return { ...host, db, rpc };
}
// The SQL statements run while `work` runs.
async function statements(db: Database.Database, work: () => Promise<unknown>) {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')), originals = new Map<string, any>(), ran: string[] = [];
  for (const method of ['run', 'get', 'all', 'iterate']) {
    const original = proto[method]; originals.set(method, original);
    proto[method] = function (this: { source: string }, ...args: unknown[]) { ran.push(this.source); return original.apply(this, args); };
  }
  try { await work(); } finally { for (const [method, original] of originals) proto[method] = original; }
  return ran;
}
type Row = { kind?: string; status?: string; at?: number; updated?: number; read?: number | null; failed?: number; dismissed?: number; snoozed?: number; declined?: number; answer?: string | null };
function item(db: Database.Database, id: string, thread: string, { kind = 'mine', status = 'answered', at = 1, updated = at, read = null, failed, dismissed, snoozed, declined, answer = status === 'answered' ? `Reply ${id}` : null }: Row = {}) {
  db.prepare('INSERT INTO items(id,kind,thread_id,status,question,answer,answered_at,created_at,updated_at,read_at,failed_at,dismissed_at,snoozed_until,declined_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, kind, thread, status, `Question ${id}`, answer, status === 'answered' ? at : null, at, updated, read, failed ?? null, dismissed ?? null, snoozed ?? null, declined ?? null);
}
const threadsRead = (readAt: number) => (args: any) => (args.threadIds ?? []).map((id: string) => makeThreadResponse({ id, lastReadAt: readAt } as any));

describe('reads taken from bb', () => {
  it('lowers only the chat bb really read, whatever the others in the batch hold', async () => {
    // `early` was last read before its answer arrived; the rest were read after 3000 and before 6000.
    const reads = (args: any) => (args.threadIds ?? []).map((id: string) => makeThreadResponse({ id, lastReadAt: id === 'early' ? 2000 : 5001 } as any));
    const h = await setup(reads, ({ threadId }) => {
      if (threadId === 'broken') throw new Error('unavailable');
      return threadId === 'sent' ? [{ seq: 1, createdAt: 5000, type: 'client/turn/requested', data: { initiator: 'user' } }] : [];
    });
    item(h.db, 'ans_seen', 'seen', { at: 3000 });
    item(h.db, 'ans_late', 'late', { at: 6000 });
    item(h.db, 'ans_sent', 'sent', { at: 3000 });
    item(h.db, 'ans_broken', 'broken', { at: 3000 });
    item(h.db, 'ans_early', 'early', { at: 3000 });
    const unread = (rows: any[]) => Object.fromEntries(rows.map(r => [r.threadId, r.unread]));
    const expected = { seen: 0, late: 1, sent: 1, broken: 1, early: 1 };
    const first = await h.rpc('recipients', { pinned: ['seen'] });
    expect(unread(first.recipients)).toEqual(expected);
    expect(unread(first.pinned)).toEqual({ seen: 0 });
    expect(h.harness.inspection.sdk.callsTo('threads.events.list').filter(call => (call[0] as any).threadId === 'seen')).toHaveLength(1);
    expect(unread((await h.rpc('recipients')).recipients)).toEqual(expected);
    expect(h.db.prepare('SELECT id FROM items WHERE read_at IS NOT NULL').all()).toEqual([{ id: 'ans_seen' }]);
  });

  it('checks 200 chats with nothing to mark in one query', async () => {
    const h = await setup(threadsRead(1));
    for (let i = 0; i < 200; i++) item(h.db, `ans_${i}`, `t${i}`, { at: 3 });
    expect(await statements(h.db, () => h.rpc('recipients'))).toHaveLength(5);
    expect(h.harness.inspection.sdk.callsTo('threads.events.list')).toEqual([]);
  });
});

describe('contact preview', () => {
  it('shows the older unread reply until it is read, keeping the time of the latest activity', async () => {
    const h = await setup();
    item(h.db, 'ans_old', 't', { at: 10 });
    item(h.db, 'ans_new', 't', { at: 20, read: 21 });
    const row = async () => (await h.rpc('recipients', { pinned: ['t'] }));
    const before = await row();
    expect(before.recipients).toMatchObject([{ preview: 'Reply ans_old', lastAt: 20, unread: 1 }]);
    expect(before.pinned).toEqual(before.recipients);
    await h.rpc('markRead', { ids: ['ans_old'] });
    expect((await row()).recipients).toMatchObject([{ preview: 'Reply ans_new', lastAt: 20, unread: 0 }]);
  });

  it('breaks a tie on the update time by the higher id', async () => {
    const h = await setup();
    for (const id of ['ans_a', 'ans_c', 'ans_b']) item(h.db, id, 'unread', { at: 10 });
    for (const id of ['ans_d', 'ans_f', 'ans_e']) item(h.db, id, 'read', { at: 10, read: 11 });
    const previews = Object.fromEntries((await h.rpc('recipients')).recipients.map((r: any) => [r.threadId, r.preview]));
    expect(previews).toEqual({ unread: 'Reply ans_c', read: 'Reply ans_f' });
  });
});

it('counts every kind of open row across a long read history, through reading and undo', async () => {
  const h = await setup();
  for (let i = 0; i < 50; i++) item(h.db, `ans_read${i}`, 't', { read: 2 });
  item(h.db, 'ans_unread', 't');
  item(h.db, 'ans_update', 't', { kind: 'update' });
  item(h.db, 'ans_waiting', 't', { status: 'waiting', read: 2 });
  item(h.db, 'ans_failed', 't', { status: 'deferred', failed: 2 });
  item(h.db, 'ans_snoozed', 't', { snoozed: 9e15 });
  item(h.db, 'ans_ask', 't', { kind: 'for_me', status: 'open' });
  item(h.db, 'ans_declined', 't', { kind: 'for_me', status: 'open', declined: 2 });
  item(h.db, 'ans_done', 't', { status: 'waiting', dismissed: 2 });
  h.db.prepare("INSERT INTO archived_threads VALUES ('gone')").run(); item(h.db, 'ans_gone', 'gone');
  h.db.prepare("INSERT INTO sub_threads VALUES ('sub')").run(); item(h.db, 'ans_sub', 'sub', { kind: 'update' }); item(h.db, 'ans_subown', 'sub');
  const all = { unread: 3, waiting: 2, forMe: 1, inbox: 5 };
  expect(await h.rpc('counts')).toEqual(all);
  const { batch } = await h.rpc('markRead', { all: true });
  expect(await h.rpc('counts')).toEqual({ unread: 0, waiting: 2, forMe: 1, inbox: 1 });
  await h.rpc('undoRead', { batch });
  expect(await h.rpc('counts')).toEqual(all);
});

it('pages a chat both ways across replies with the same activity time', async () => {
  const h = await setup();
  const ids = Array.from({ length: 9 }, (_, i) => `ans_${i}`);
  ids.forEach((id, i) => item(h.db, id, 't', { at: i < 2 ? 1 : i < 7 ? 2 : 3, read: 4 }));
  const page = (input: object) => h.rpc('list', { view: 'all', threadId: 't', order: 'activity', limit: 2, ...input });
  const older: string[] = [];
  for (let cursor: string | null | undefined; cursor !== null;) {
    const result: any = await page(cursor ? { cursor } : {});
    older.push(...result.items.map((r: any) => r.id)); cursor = result.nextCursor;
  }
  expect(older).toEqual([...ids].reverse());
  const jump = await page({ anchor: 'ans_3' });
  expect(jump.items.map((r: any) => r.id)).toEqual(['ans_3', 'ans_2']);
  const newer: string[] = [];
  for (let after = jump.newerCursor; after;) {
    const result: any = await page({ after });
    newer.unshift(...result.items.map((r: any) => r.id)); after = result.newerCursor;
  }
  expect(newer).toEqual(['ans_8', 'ans_7', 'ans_6', 'ans_5', 'ans_4']);
});

it('starts a page deep inside one activity time at the cursor on the index, in both directions', async () => {
  const h = await setup();
  for (let i = 100; i < 200; i++) item(h.db, `ans_${i}`, 't', { at: 5, read: 6 });
  h.db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('t',1,1)").run();
  for (const [input, side] of [[{ cursor: '5|ans_110' }, '<'], [{ after: '5|ans_190' }, '>']] as const) {
    const ran = await statements(h.db, () => h.rpc('list', { view: 'all', threadId: 't', order: 'activity', limit: 50, ...input }));
    const searches = ran.filter(sql => sql.includes('AS list_at'))
      .flatMap(sql => (h.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(1)) as { detail: string }[]).map(row => row.detail));
    // The tied rows are sought by id and the rest by time: neither range walks the rows already passed.
    expect(searches).toEqual([
      `SEARCH items USING INDEX items_thread_activity (thread_id=? AND <expr>=? AND id${side}?)`,
      `SEARCH items USING INDEX items_thread_activity (thread_id=? AND <expr>${side}?)`,
    ]);
  }
});

it('reconciles unchanged chats with one mark read per batch and writes only what changed', async () => {
  const changed: Record<string, object> = {};
  const h = await setup(args => (args.threadIds ?? []).map((id: string) => makeThreadResponse({ id, updatedAt: 100, ...changed[id] } as any)));
  const driver = createDriver(h.bb, h.db, () => {});
  cleanup.push(() => driver.dispose());
  for (let i = 0; i < 400; i++) h.db.prepare('INSERT INTO threads_state(thread_id,last_seq,updated_at,ingested_thread_updated_at) VALUES (?,1,100,100)').run(`t${i}`);
  expect(await statements(h.db, () => driver.reconcile())).toHaveLength(3);
  expect(h.harness.inspection.sdk.callsTo('threads.events.list')).toEqual([]);
  // A new parent and an archive, neither moving updatedAt.
  changed.t1 = { parentThreadId: 'root' };
  changed.t300 = { archivedAt: 5 };
  await driver.reconcile();
  const marks = (table: string) => h.db.prepare(`SELECT thread_id FROM ${table}`).all();
  expect(marks('sub_threads')).toEqual([{ thread_id: 't1' }]);
  expect(marks('archived_threads')).toEqual([{ thread_id: 't300' }]);
  delete changed.t1; delete changed.t300;
  await driver.reconcile();
  expect(marks('sub_threads')).toEqual([]);
  expect(marks('archived_threads')).toEqual([]);
});
