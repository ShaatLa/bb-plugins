import {afterEach, expect, it, vi} from 'vitest';
import Database from 'better-sqlite3';
import {createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {registerRecovery, RECOVERY_WAIT, VERIFY_RETRY_WAIT} from './recovery';
import {migrations} from './schema';

const pluginId = 'agent-hub';
const threadId = 'thr_example';
const errorThread = {id:threadId, status:'error'} as const;
const hold = {kind:'plugin', pluginId, reason:RECOVERY_WAIT} as const;
const verification = {...hold, reason:VERIFY_RETRY_WAIT};
const now = 2_000_000;
const own = {threadId, id:'queued_example', originPluginId:pluginId, createdAt:now};
const retryPayload = {kind:'retry', reason:'Rate limited', attempt:2, retryOfTurnRequestId:'req_example'} as const;
const retry = (id: string, sendAt: number | null, state: 'scheduled' | 'failed_retrying' | 'failed_exhausted' | 'queued' = 'scheduled') =>
  makeQueueEntry({id,threadId,payload:retryPayload,sendAt,state,waitingOn:null});
const disposers: (() => Promise<void>)[] = [];
const databases: Database.Database[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture(db: Database.Database | null = null) {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const {bb,harness} = createFakePluginHost({pluginId,sdk:{threads:{
    queue:{list:async () => []},
    get:async () => makeThreadResponse(errorThread),
  }}});
  disposers.push(() => harness.lifecycle.dispose());
  return {bb, harness, decide:registerRecovery(bb, db)};
}

it('holds inline and queued input for the earliest listed retry, backs off for a due row, and releases on confirmed absence', async () => {
  const {harness,decide} = fixture();
  const listed = [
    retry('exhausted', now + 5_000, 'failed_exhausted'),
    retry('later', now + 300_000),
    retry('first', now + 120_000, 'failed_retrying'),
  ];
  harness.sdk.stub('threads.queue.list', async ({threadId}) => threadId ? listed : []);
  const inline = makeMessageDispatchHookContext({thread:errorThread,originPluginId:pluginId});
  const queued = makeMessageDispatchHookContext({thread:errorThread,queuedMessages:[own]});
  expect(await decide(inline)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 120_000});
  expect(await decide(queued)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 120_000});
  vi.mocked(Date.now).mockReturnValue(now + 120_000);
  listed.splice(0, listed.length, retry('due', null, 'queued'));
  expect(await decide(queued)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 240_000});
  vi.mocked(Date.now).mockReturnValue(now + 2_000_000);
  expect(await decide(queued)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 2_900_000});
  // Cancelled rows and separately claimed retries are absent from this SDK read.
  listed.splice(0, listed.length);
  expect(await decide(queued)).toEqual({action:'proceed'});
  listed.push(retry('exhausted', null, 'failed_exhausted'), {
    ...retry('superseded', null), waitingOn:{kind:'superseded'},
  });
  expect(await decide(inline)).toEqual({action:'proceed'});
});

it('skips the lookup for foreign, mixed, retry, healthy, join-turn and draft attempts', async () => {
  const {harness,decide} = fixture();
  const read = vi.fn(async (_args: {threadId?: string}) => []);
  harness.sdk.stub('threads.queue.list', read);
  for (const context of [
    {thread:{...errorThread,status:'idle' as const},originPluginId:pluginId},
    {thread:{...errorThread,status:'active' as const},originPluginId:pluginId},
    {thread:errorThread,originPluginId:pluginId,attempt:'join-turn' as const},
    {thread:errorThread,originPluginId:null},
    {thread:errorThread,originPluginId:'other-plugin'},
    {thread:errorThread,queuedMessages:[own,{...own,id:'other',originPluginId:null}]},
    {thread:errorThread,queuedMessages:[own,{...own,id:'other-plugin',originPluginId:'work-board'}]},
    {thread:errorThread,queuedMessages:[{...own,id:'retry',payload:retryPayload,state:'claimed' as const}]},
    {thread:errorThread,queuedMessages:[own,{...own,id:'retry',payload:retryPayload}]},
  ]) {
    expect(await decide(makeMessageDispatchHookContext(context))).toEqual({action:'proceed'});
  }
  expect(await decide(makeMessageDispatchHookContext({
    thread:errorThread,queuedMessages:[{...own,waitingOn:{...hold,reason:'Draft'}}],
  }))).toEqual({action:'wait',reason:'Draft'});
  expect(await decide(makeMessageDispatchHookContext({
    thread:errorThread,originPluginId:pluginId,experimental_submission:{pluginId,data:{kind:'draft'}},
  }))).toEqual({action:'wait',reason:'Draft'});
  expect(read.mock.calls.filter(([argument]) => argument?.threadId)).toHaveLength(0);
});

it('continues verification without an age limit and across restart', async () => {
  const start = fixture();
  const held = makeQueueEntry({...own,waitingOn:verification});
  const input = makeMessageDispatchHookContext({thread:errorThread,queuedMessages:[held]});
  start.harness.sdk.stub('threads.queue.list', async ({threadId}) => {
    if (threadId) throw new Error('queue lookup failed');
    return [];
  });
  expect(await start.decide(input)).toEqual({action:'wait',reason:VERIFY_RETRY_WAIT,sendAt:now + 60_000});
  for (const elapsed of [60_000, 300_000, 900_000]) {
    vi.mocked(Date.now).mockReturnValue(now + elapsed);
    expect(await start.decide(input)).toEqual({action:'wait',reason:VERIFY_RETRY_WAIT,sendAt:now + elapsed + 60_000});
  }
  const restarted = fixture();
  vi.mocked(Date.now).mockReturnValue(now + 86_400_000);
  restarted.harness.sdk.stub('threads.queue.list', async ({threadId}) => {
    if (threadId) throw new Error('queue lookup failed');
    return [held];
  });
  await vi.waitFor(() => expect(restarted.harness.recheckCount).toBe(1));
  expect(await restarted.decide(input)).toEqual({action:'wait',reason:VERIFY_RETRY_WAIT,sendAt:now + 86_460_000});
  restarted.harness.sdk.stub('threads.queue.list', async () => [retry('visible', now + 86_520_000)]);
  expect(await restarted.decide(input)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 86_520_000});
  restarted.harness.sdk.stub('threads.queue.list', async () => []);
  expect(await restarted.decide(input)).toEqual({action:'proceed'});
});

it.each([
  ['thread.active', 'success'],
  ['thread.idle', 'failure'],
  ['thread.archived', 'success'],
  ['thread.deleted', 'failure'],
] as const)('rechecks after %s invalidates a queue read that returns %s', async (event, outcome) => {
  const {harness,decide} = fixture();
  const input = makeMessageDispatchHookContext({thread:errorThread,originPluginId:pluginId});
  let finishOldRead!: () => void;
  const oldRead = new Promise<never[]>((resolve, reject) => {
    finishOldRead = outcome === 'success' ? () => resolve([]) : () => reject(new Error('old queue read failed'));
  });
  harness.sdk.stub('threads.queue.list', ({threadId}) => threadId ? oldRead : Promise.resolve([]));
  const staleDecision = decide(input);

  const thread = makeThreadResponse({id:threadId,status:event === 'thread.idle' ? 'idle' : 'active'});
  if (event === 'thread.idle') await harness.emitThreadEvent(event, {thread,lastAssistantText:null});
  else await harness.emitThreadEvent(event, {thread});
  finishOldRead();
  expect(await staleDecision).toEqual({action:'wait',reason:VERIFY_RETRY_WAIT,sendAt:now + 1_000});

  expect(await decide(makeMessageDispatchHookContext({thread:{...errorThread,status:'idle'},originPluginId:pluginId}))).toEqual({action:'proceed'});
  harness.sdk.stub('threads.queue.list', async () => [retry('visible', now + 90_000)]);
  expect(await decide(input)).toEqual({action:'wait',reason:RECOVERY_WAIT,sendAt:now + 90_000});
});

it('defers for verification when the one-second queue read deadline expires', async () => {
  vi.useFakeTimers();
  const {harness,decide} = fixture();
  harness.sdk.stub('threads.queue.list', ({threadId}) => !threadId ? Promise.resolve([]) : new Promise(() => {}));
  const decision = decide(makeMessageDispatchHookContext({thread:errorThread,originPluginId:pluginId}));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await decision).toEqual({action:'wait',reason:VERIFY_RETRY_WAIT,sendAt:now + 60_000});
});

it('hydrates recovery rows, wakes on idle and on retry removal, and forgets the row after dispatch', async () => {
  const {harness,decide} = fixture();
  const held = makeQueueEntry({...own,waitingOn:hold});
  harness.sdk.stub('threads.queue.list', async ({waitHolder}) => waitHolder === 'plugin:agent-hub' ? [held] : []);
  await vi.waitFor(() => expect(harness.recheckCount).toBe(1));
  const idle = makeThreadResponse({id:threadId,status:'idle'});
  await harness.emitThreadEvent('message.cancelled', {entry:retry('cancelled', null)});
  expect(harness.recheckCount).toBe(2);
  await harness.emitThreadEvent('thread.idle', {thread:idle,lastAssistantText:null});
  expect(harness.recheckCount).toBe(3);
  expect(await decide(makeMessageDispatchHookContext({thread:idle,queuedMessages:[held]}))).toEqual({action:'proceed'});
  await harness.emitThreadEvent('message.dispatched', {entry:held});
  await harness.emitThreadEvent('thread.idle', {thread:idle,lastAssistantText:null});
  expect(harness.recheckCount).toBe(3);
});

it('reports one attributed parent line per booked child episode across rechecks and restart, with no cascade', async () => {
  const db = new Database(':memory:');
  databases.push(db);
  for (const migration of migrations) db.exec(migration);
  const parentId = 'thr_parent';
  const child = makeThreadResponse({...errorThread,parentThreadId:parentId,parentNotifications:'stuck'});
  const parent = makeThreadResponse({id:parentId,status:'error',parentThreadId:'thr_grandparent'});
  const held = makeQueueEntry({...own,waitingOn:hold,senderThreadId:null});
  const parentLine = makeQueueEntry({...own,id:'parent_line',threadId:parentId,senderThreadId:threadId,waitingOn:hold});
  const send = vi.fn(async () => ({ok:true as const,delivery:'sent' as const}));
  let listed = [held, retry('booked', now + 120_000)];
  const wire = (harness: ReturnType<typeof fixture>['harness']) => {
    harness.sdk.stub('threads.queue.list', async ({threadId: destination}) => destination === threadId ? listed : destination === parentId ? [parentLine, {...retry('parent_retry', now + 120_000), threadId:parentId}] : []);
    harness.sdk.stub('threads.get', async ({threadId: destination}) => destination === parentId ? parent : child);
    harness.sdk.stub('threads.send', send);
  };
  const initial = fixture(db);
  wire(initial.harness);
  await initial.harness.emitThreadEvent('message.queued', {entry:held});
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({
    threadId:parentId,senderThreadId:threadId,mode:'queue-if-active',
    input:[expect.objectContaining({type:'text',text:`Agent Hub is holding a message for failed child @thread:${threadId} while its retry is booked.`})],
  }));
  listed = [held, {...retry('renewed', now + 180_000), payload:{...retryPayload,attempt:3}}];
  await initial.harness.emitThreadEvent('message.queued', {entry:held});
  const restarted = fixture(db);
  wire(restarted.harness);
  await restarted.harness.emitThreadEvent('message.queued', {entry:held});
  await restarted.harness.emitThreadEvent('message.queued', {entry:parentLine});
  expect(await restarted.decide(makeMessageDispatchHookContext({thread:parent,queuedMessages:[parentLine]})))
    .toMatchObject({action:'wait',reason:RECOVERY_WAIT});
  expect(send).toHaveBeenCalledTimes(1);
});

it('suppresses parent lines when the hold is gone or the parent has opted out', async () => {
  const db = new Database(':memory:');
  databases.push(db);
  for (const migration of migrations) db.exec(migration);
  const {harness} = fixture(db);
  const held = makeQueueEntry({...own,waitingOn:hold,senderThreadId:null});
  const send = vi.fn(async () => ({ok:true as const,delivery:'sent' as const}));
  const child = makeThreadResponse({...errorThread,parentThreadId:'thr_parent',parentNotifications:'off'});
  harness.sdk.stub('threads.get', async () => child);
  harness.sdk.stub('threads.queue.list', async ({threadId}) => threadId ? [held, retry('booked', now + 120_000)] : []);
  harness.sdk.stub('threads.send', send);
  await harness.emitThreadEvent('message.queued', {entry:held});
  expect(send).not.toHaveBeenCalled();
  child.parentNotifications = 'stuck';
  harness.sdk.stub('threads.queue.list', async ({threadId}) => threadId ? [retry('booked', now + 120_000)] : []);
  await harness.emitThreadEvent('message.queued', {entry:held});
  expect(send).not.toHaveBeenCalled();
});

it('releases the parent-notice claim on an explicit refusal and retains it on an uncertain outcome', async () => {
  const db = new Database(':memory:');
  databases.push(db);
  for (const migration of migrations) db.exec(migration);
  const {harness} = fixture(db);
  const held = makeQueueEntry({...own,waitingOn:hold,senderThreadId:null});
  const child = makeThreadResponse({...errorThread,parentThreadId:'thr_parent',parentNotifications:'stuck'});
  const send = vi.fn(async () => ({ok:true as const,delivery:'sent' as const}))
    .mockRejectedValueOnce(Object.assign(new Error('Parent is temporarily unavailable'), {status:409}))
    .mockRejectedValueOnce(new Error('Connection closed before receipt'));
  harness.sdk.stub('threads.get', async () => child);
  harness.sdk.stub('threads.queue.list', async ({threadId}) => threadId ? [held, retry('booked', now + 120_000)] : []);
  harness.sdk.stub('threads.send', send);
  const claim = () => db.prepare('SELECT retry_request_id FROM recovery_parent_notices').get();
  const log = () => harness.logEntries.map(entry => entry.message).join('\n');
  await harness.emitThreadEvent('message.queued', {entry:held});
  await vi.waitFor(() => expect(log()).toContain('Not sent: Parent is temporarily unavailable'));
  expect(claim()).toBeUndefined();
  await harness.emitThreadEvent('message.queued', {entry:held});
  await vi.waitFor(() => expect(log()).toContain('Delivery uncertain'));
  expect(send).toHaveBeenCalledTimes(2);
  expect(claim()).toEqual({retry_request_id:'req_example'});
});
