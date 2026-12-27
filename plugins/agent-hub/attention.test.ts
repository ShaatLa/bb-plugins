import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { migrations } from './schema';
import plugin from './server';
const cleanups: (() => unknown)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of cleanups.splice(0).reverse()) await f(); });
const project = 'proj_example';
async function setup(dataDir?: string, before?: (db: Database.Database) => void) {
  const host = createFakePluginHost({ pluginId: 'agent-hub', ...(dataDir ? { dataDir } : {}), sdk: { threads: { list: async () => [] }, projects: { list: async () => [] } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  if (before) { host.bb.storage.migrate(db, migrations); before(db); }
  await plugin(host.bb);
  const run = (...args: string[]) => host.harness.behavior.runCli(['attention', ...args]);
  const read = async (...args: string[]) => {
    const result = await run('--project', project, ...args);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  };
  return { host, db, run, read };
}
function add(db: Database.Database, id: string, kind: 'mine' | 'for_me', thread: string, status: string, projectId = project) {
  db.prepare('INSERT INTO items (id,kind,thread_id,project_id,status,question,created_at,updated_at) VALUES (?,?,?,?,?,?,1,1)').run(id, kind, thread, projectId, status, 'Private text');
}
function seed(db: Database.Database, from: number, to: number) {
  for (let i = from; i < to; i++) {
    add(db, `ans_w${i}`, 'mine', `thr_${i}`, i % 2 === 0 ? 'deferred' : 'waiting');
    add(db, `ans_q${i}`, 'for_me', `thr_${i}`, 'open');
  }
}
it('returns project counts and ids without texts, writes, sync or notifications', async () => {
  const { host, db, read } = await setup();
  seed(db, 0, 20);
  add(db, 'ans_other', 'mine', 'thr_other', 'waiting', 'proj_other');
  db.prepare("UPDATE items SET declined_at=1 WHERE id IN ('ans_q1','ans_q2')").run();
  db.prepare("UPDATE items SET failed_at=1 WHERE id IN ('ans_w3','ans_q4')").run();
  const state = () => [db.prepare('SELECT total_changes() AS n').get(), host.harness.inspection.sdk.calls.length, host.harness.inspection.realtimeSignals.length, host.harness.inspection.experimental_rpcInvalidations.length];
  const before = state();
  const counts = { waiting: 10, deferred: 10, open: 18, failedAmongPending: 1 };
  expect(await read()).toEqual({ project, counts });
  const full = await read('--ids');
  expect(state()).toEqual(before);
  expect(full).toEqual({ project, counts, columns: ['threadId', 'id', 'status', 'failed'], items: expect.any(Array) });
  expect(full.items).toHaveLength(38);
  expect(full.items).toContainEqual(['thr_3', 'ans_w3', 'waiting', true]);
  expect(full.items).toContainEqual(['thr_4', 'ans_q4', 'open', false]);
  expect(JSON.stringify(full)).not.toMatch(/Private|ans_other/);
  seed(db, 20, 53);
  expect((await read('--ids')).items).toHaveLength(104);
});
it('leaves out exactly the rows the list views hide', async () => {
  const { host, db, read } = await setup();
  add(db, 'ans_seen', 'mine', 't', 'waiting');
  add(db, 'ans_archived', 'mine', 'archived', 'waiting');
  add(db, 'ans_dismissed', 'mine', 't', 'waiting');
  add(db, 'ans_gone', 'for_me', 't', 'open');
  add(db, 'ans_brief', 'mine', 'sub', 'waiting');
  add(db, 'ans_own', 'mine', 'sub', 'deferred');
  add(db, 'ans_chat', 'for_me', 'sub', 'open');
  add(db, 'ans_ask', 'for_me', 'sub', 'open');
  db.exec("INSERT INTO archived_threads VALUES ('archived'); INSERT INTO sub_threads VALUES ('sub')");
  db.exec("UPDATE items SET dismissed_at=1 WHERE id='ans_dismissed'; UPDATE items SET thread_deleted=1 WHERE id='ans_gone'");
  db.exec("UPDATE items SET spawned=1 WHERE id='ans_brief'; UPDATE items SET chat_asked=1 WHERE id='ans_chat'");
  const listed: string[] = [];
  for (const view of ['waiting', 'for_me']) {
    const page = JSON.parse((await host.harness.behavior.runCli(['list', '--project', project, '--view', view, '--json'])).stdout);
    listed.push(...page.items.map((r: { id: string; status: string }) => `${r.id} ${r.status}`));
  }
  const ids = (await read('--ids')).items.map((r: string[]) => `${r[1]} ${r[2]}`);
  expect(ids.sort()).toEqual(['ans_ask open', 'ans_own deferred', 'ans_seen waiting']);
  expect(listed.sort()).toEqual(ids);
});
it('tells an empty project from a bad request or an unreadable store', async () => {
  const { db, run, read } = await setup();
  expect(await read()).toEqual({ project, counts: { waiting: 0, deferred: 0, open: 0, failedAmongPending: 0 } });
  for (const args of [[], ['--project', 'example'], ['--project', '']]) {
    const result = await run(...args);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain('counts');
  }
  vi.spyOn(db, 'prepare').mockImplementation(() => { throw new Error('disk I/O error'); });
  const failed = await run('--project', project);
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stdout).not.toContain('counts');
});
it.each([['an empty', false], ['a nonempty', true]])('gives no totals after a failed import over %s store', async (_name, filled) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'plugins/answers'), { recursive: true });
  const old = new Database(join(dir, 'plugins/answers/data.db'));
  for (const sql of migrations) old.exec(sql);
  old.close();
  writeFileSync(join(dir, 'bb.db'), 'invalid database');
  const { run } = await setup(dir, filled ? db => add(db, 'ans_new', 'mine', 't', 'waiting') : undefined);
  const result = await run('--project', project);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).not.toContain('counts');
  expect(result.stderr).toContain('migration failed');
});
