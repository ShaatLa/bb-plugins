import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MIGRATIONS } from '../store/schema';
import { createStore } from '../store/write';
import { createExtSource } from './ext';
import { createBbEvents } from './bb-events';
import { createCodexSource } from './codex';
import { createScheduler } from './scheduler';
import type { UsageRow } from '../contract';

vi.mock('node:timers/promises', () => ({ setImmediate: vi.fn(async (_value?: unknown, options?: { signal?: AbortSignal }) => { options?.signal?.throwIfAborted(); }) }));

const row = (o: Partial<UsageRow> = {}): UsageRow => ({key:'r',ts:1_000_000,threadId:'t',projectId:'p',provider:'claude-code',model:'claude-sonnet-5-5',tier:'standard',tierRaw:'',promptTokens:100,band:0,conv:'',freshIn:100,cacheRead:0,cacheWriteShort:0,cacheWriteLong:0,output:0,reasoning:0,turnId:null,source:'claude-file',flags:0,...o});
const settingsValue = {rawRetentionDays:30,referenceModel:'claude-sonnet-5-5',priceOverrides:'{}',includeOutsideBb:false};
let dispose: (()=>Promise<void>) | undefined;
beforeEach(()=> {vi.useFakeTimers();vi.setSystemTime(1_000_000);});
afterEach(async()=> {await dispose?.();dispose=undefined;vi.useRealTimers();});
type TestEvent = {id:string;seq:number;createdAt:number;type:string;data:unknown;scope:{kind:'thread'}|{kind:'turn';turnId:string}};
function setup(provider='claude-code', found=true, available=true, realEvents?:TestEvent[], externalRpc?: (id:string, method:string, input:unknown)=>Promise<unknown>, listed?:ReturnType<typeof makeThreadResponse>[], resumeMetadata=false, codexRoot?:string) {
  const thread = makeThreadResponse({id:'t',projectId:'p',providerId:provider,environmentId:null,createdAt:1});
  const list=vi.fn(async(args?:{archived?:boolean;offset?:number;limit?:number;includeHidden?:boolean;projectId?:string})=>(listed??[]).filter(t=>!!t.archivedAt===!!args?.archived).slice(args?.offset??0,(args?.offset??0)+(args?.limit??100)));
  const {bb,harness} = createFakePluginHost({pluginId:'tokenomos',sdk:{threads:{list,get:async args=>listed?.find(t=>t.id===args.threadId)??thread,events:{list:async a=>(realEvents??[]).filter(e=>e.seq>Number(a.afterSeq)).slice(0,100)}}}});
  dispose=()=>harness.lifecycle.dispose();
  const db=bb.storage.database();bb.storage.migrate(db,MIGRATIONS);const store=createStore(db);
  const settings=bb.settings.define({rawRetentionDays:{type:'number',label:'raw',default:30},referenceModel:{type:'string',label:'ref',default:settingsValue.referenceModel},priceOverrides:{type:'string',label:'price',default:'{}'},includeOutsideBb:{type:'boolean',label:'outside',default:false}});
  const file={locate:vi.fn(async()=>found),flushThread:vi.fn(async(_info?: unknown, _signal?: AbortSignal)=>({rows:[] as UsageRow[],parseErrors:0,commit:vi.fn(),more:undefined as boolean | undefined})),scanOutside:vi.fn(async()=>({rows:[],commit:vi.fn()}))};
  const events={flushThread:vi.fn(async(_id?:string,_fallback?:boolean)=>({rows:[] as UsageRow[],candidates:[] as UsageRow[],touched:false,...({} as {more?:boolean})})),coverage:vi.fn(async()=>({uncoveredStreak:0,firstUncoveredStart:null as number|null,lastCoveredTurnStart:null as number|null})),onRowsApplied:vi.fn()};
  const ext={pollUsage:vi.fn(async()=>({rows:[] as UsageRow[],available})),pollCompactions:vi.fn(async()=>({matched:0,available:true}))};
  if(resumeMetadata){for(const dto of (listed??[]).slice(0,100))store.noteThread(dto);store.setCursor('backfill-metadata',{archived:false,offset:100,done:false,total:100});}
  let actualEvents:ReturnType<typeof createBbEvents>|undefined;
  const scheduler=createScheduler({bb,db,store,settings,files:{'claude-file':file,'codex-file':codexRoot?createCodexSource({db,store,root:join(codexRoot,'sessions'),archivedRoot:join(codexRoot,'archive')}):file},sources:sdk=>({bbEvents:realEvents?(actualEvents=createBbEvents({db,store,sdk,log:bb.log})):events,ext:externalRpc?createExtSource({db,store,callRpc:externalRpc}):ext})});
  const service = harness.behavior.runService('ingest');
  const emit=()=>harness.behavior.emitThreadEvent('experimental_thread.events',{thread,sequence:1});
  const step=()=>vi.advanceTimersByTimeAsync(5000);
  const source=()=>db.prepare('SELECT source,state FROM thread_source WHERE thread_id=?').get('t');
  const total=()=> (db.prepare('SELECT SUM(fresh_in) n FROM thread_tokens').get() as {n:number}).n;
  return {bb,harness,db,store,file,events,ext,thread,emit,step,source,total,service,list,actualEvents,scheduler};
}
it.each([['claude-code',true,true,'claude-file'],['codex',true,true,'codex-file'],['local-models',false,true,'local-log'],['antigravity',false,true,'agy-log'],['antigravity',false,false,'bb-events'],['other',false,false,'bb-events']])('selects %s (file %s, RPC %s)',async(provider,found,available,expected)=>{
  const s=setup(provider,found,available);await s.emit();await s.step();expect(s.source()).toMatchObject({source:expected});
});
it('waits ten minutes from first usage, then falls back and replaces retained fallback with a late file',async()=>{
  const s=setup('claude-code',false);s.events.flushThread.mockResolvedValueOnce({rows:[],candidates:[row({key:'bb',source:'bb-events'})],touched:true});
  await s.emit();await s.step();expect(s.source()).toMatchObject({source:'claude-file'});expect(s.total()).toBe(null);
  await vi.advanceTimersByTimeAsync(600_000);expect(s.source()).toMatchObject({source:'bb-events'});expect(s.total()).toBe(100);
  s.file.locate.mockResolvedValue(true);s.file.flushThread.mockResolvedValue({rows:[row()],parseErrors:0,commit:vi.fn(),more:undefined});await s.step();
  expect(s.source()).toMatchObject({source:'claude-file'});expect(s.total()).toBe(100);expect(s.db.prepare('SELECT source FROM usage_raw').all()).toEqual([{source:'claude-file'}]);
});
it('keeps fallback after raw expiry and exposes why',async()=>{
  const s=setup();s.store.noteThread(s.thread);s.db.prepare("INSERT INTO thread_source VALUES ('t','bb-events',0,'ok')").run();
  s.store.applyRows([row({source:'bb-events'})]);s.db.prepare('DELETE FROM usage_raw').run();
  s.file.flushThread.mockResolvedValue({rows:[row()],parseErrors:0,commit:vi.fn(),more:undefined});await s.emit();await s.step();
  expect(s.source()).toMatchObject({source:'bb-events'});expect(s.total()).toBe(100);expect(s.db.prepare('SELECT last_error FROM source_status WHERE source=?').get('bb-events')).toEqual({last_error:'Source switch deferred: raw rows have expired'});
});
it('does not degrade while a large transcript is still being caught up (more: true)',async()=>{
  const s=setup();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  s.events.coverage.mockResolvedValue({uncoveredStreak:3,firstUncoveredStart:900000,lastCoveredTurnStart:null});
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'old',ts:100000})],parseErrors:0,commit:vi.fn(),more:true});
  s.file.flushThread.mockImplementationOnce(async()=>{await gate;return {rows:[],parseErrors:0,commit:vi.fn(),more:false};});
  await s.emit();await s.step();expect(s.source()).toMatchObject({state:'ok'});
  s.events.coverage.mockResolvedValue({uncoveredStreak:0,firstUncoveredStart:null,lastCoveredTurnStart:null});release();await vi.advanceTimersByTimeAsync(0);
});
it('opens and closes degraded intervals without counting a later transcript of the same call twice',async()=>{
  const s=setup();
  s.events.flushThread.mockResolvedValueOnce({rows:[],candidates:[row({key:'bb',ts:900_000,source:'bb-events'})],touched:true});
  s.events.coverage.mockResolvedValue({uncoveredStreak:3,firstUncoveredStart:900_000,lastCoveredTurnStart:null});
  await s.emit();await s.step();expect(s.source()).toMatchObject({state:'degraded'});expect(s.total()).toBe(100);
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'late',ts:900_000})],parseErrors:0,commit:vi.fn(),more:undefined});await s.emit();await s.step();expect(s.total()).toBe(100);expect(s.source()).toMatchObject({state:'degraded'});
  const ts=Date.now()+1;s.db.prepare("INSERT INTO turns(thread_id,turn_id,started_at,completed_at,reported_usage) VALUES ('t','new',?,?,1)").run(ts-1,ts+1);
  s.events.flushThread.mockResolvedValueOnce({rows:[],candidates:[row({key:'bb2',ts,source:'bb-events'})],touched:true});
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'file2',ts})],parseErrors:0,commit:vi.fn(),more:undefined});
  s.events.coverage.mockResolvedValue({uncoveredStreak:0,firstUncoveredStart:null,lastCoveredTurnStart:ts-1});await s.emit();await s.step();
  expect(s.source()).toMatchObject({state:'ok'});expect(s.total()).toBe(200);
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'file3',ts:Date.now()+1})],parseErrors:0,commit:vi.fn(),more:undefined});await s.emit();await s.step();expect(s.total()).toBe(300);
});
it('throttles invalidation and guarantees a trailing settings invalidation',async()=>{
  const s=setup();await vi.advanceTimersByTimeAsync(0);await s.emit();const n=s.harness.experimental_rpcInvalidations.length;
  await vi.advanceTimersByTimeAsync(1000);await s.harness.behavior.setSettings({priceOverrides:'{"m":{"input":1}}'});
  await s.harness.behavior.setSettings({referenceModel:'other'});expect(s.harness.experimental_rpcInvalidations).toHaveLength(n);
  await vi.advanceTimersByTimeAsync(4000);expect(s.harness.experimental_rpcInvalidations).toHaveLength(n+1);
});
it('records a file error and retries the thread without stopping other sources',async()=>{
  const s=setup();s.file.locate.mockRejectedValueOnce(new Error('unreadable'));await s.emit();await s.step();
  expect(s.harness.logEntries.some(e=>e.level==='warn')).toBe(true);await s.step();expect(s.source()).toMatchObject({source:'claude-file'});
});
it('stops reading a thread deleted from bb instead of failing its source on every pass',async()=>{
  const s=setup('antigravity',false,false);
  s.events.flushThread.mockRejectedValue(new Error('HTTP 404: Thread not found'));
  await s.emit();await s.step();
  expect((s.db.prepare("SELECT deleted_at FROM threads WHERE id='t'").get() as {deleted_at:number}).deleted_at).toBeGreaterThan(0);
  expect(s.db.prepare("SELECT 1 FROM source_status WHERE last_error IS NOT NULL").get()).toBeUndefined();
  const calls=s.events.flushThread.mock.calls.length;
  await s.step();await s.step();
  expect(s.events.flushThread.mock.calls.length).toBe(calls);
});

it('applies external calls and outside scans in the service, with a commit for each file batch',async()=>{
  const s=setup('local-models');const commit=vi.fn();
  s.ext.pollUsage.mockResolvedValueOnce({rows:[row({source:'local-log',provider:'local-models'})],available:true});
  s.file.scanOutside.mockResolvedValue({rows:[row({key:'outside',threadId:'',projectId:'~outside'})] as never[],commit});
  await s.harness.behavior.setSettings({includeOutsideBb:true});await s.emit();await s.step();
  expect(s.total()).toBe(100);expect(commit).toHaveBeenCalledTimes(2);
  expect(s.db.prepare('SELECT COUNT(*) n FROM usage_raw').get()).toEqual({n:2});
});
it('limits dirty batches to fifty threads and keeps a pending flush single flight',async()=>{
  const s=setup('other');await vi.advanceTimersByTimeAsync(0);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  s.events.flushThread.mockImplementationOnce(async()=>{await gate;return {rows:[],candidates:[],touched:false};});
  for(let i=0;i<55;i++)await s.harness.behavior.emitThreadEvent('thread.created',{thread:{...s.thread,id:`t${i}`}});
  await s.step();expect(s.events.flushThread).toHaveBeenCalledTimes(1);await s.step();expect(s.events.flushThread).toHaveBeenCalledTimes(1);
  release();await vi.advanceTimersByTimeAsync(0);expect(s.events.flushThread).toHaveBeenCalledTimes(50);
  await s.step();expect(s.events.flushThread).toHaveBeenCalledTimes(55);
});
it('backs up degradation to decision time when raw rows have expired',async()=>{
  const s=setup();s.store.noteThread(s.thread);s.store.applyRows([row({ts:100})]);s.db.prepare('DELETE FROM usage_raw').run();
  s.events.coverage.mockResolvedValue({uncoveredStreak:3,firstUncoveredStart:900_000,lastCoveredTurnStart:null});
  s.events.flushThread.mockResolvedValueOnce({rows:[],candidates:[row({key:'old',ts:900_001,source:'bb-events'})],touched:true});
  await s.emit();await s.step();expect(s.source()).toMatchObject({state:'degraded'});expect(s.total()).toBe(100);
  expect(s.db.prepare("SELECT from_ts FROM source_interval WHERE source='bb-events'").get()).toEqual({from_ts:1_000_000});
});
it('keeps fallback totals if reading a late file fails before the switch transaction',async()=>{
  const s=setup();s.store.noteThread(s.thread);s.store.applyRows([row({source:'bb-events'})]);s.db.prepare("INSERT INTO thread_source VALUES ('t','bb-events',0,'ok')").run();
  s.file.flushThread.mockRejectedValue(new Error('file read failed'));await s.emit();await s.step();
  expect(s.total()).toBe(100);expect(s.source()).toMatchObject({source:'bb-events'});
});
it('aborts the run signal and stops within 1500 ms even if a file flush ignores cancellation',async()=>{
  const s=setup();await vi.advanceTimersByTimeAsync(0);
  let release!:()=>void;
  const gate=new Promise<never>(resolve=>{release=()=>resolve({rows:[],parseErrors:0,commit:vi.fn()} as never);});
  s.file.flushThread.mockImplementationOnce(async()=>gate);
  await s.emit();await s.step();
  expect(s.file.flushThread).toHaveBeenCalled();
  const signal=s.file.flushThread.mock.calls.at(-1)![1]!;
  const applied=s.events.onRowsApplied.mock.calls.length;
  let done=false;s.service.done.then(()=>{done=true;});s.service.controller.abort();
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1499);expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);await s.service.done;expect(done).toBe(true);
  release();await vi.advanceTimersByTimeAsync(0);
  expect(s.events.onRowsApplied).toHaveBeenCalledTimes(applied);
});
it('flushes a source again when it reports more rows',async()=>{
  const s=setup();await vi.advanceTimersByTimeAsync(0);
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'first'})],parseErrors:0,commit:vi.fn(),more:true});
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'second'})],parseErrors:0,commit:vi.fn(),more:false});
  await s.emit();await s.step();await s.step();
  expect(s.file.flushThread).toHaveBeenCalledTimes(2);expect(s.total()).toBe(200);
});
it('splits large external results into transactions of at most 1000 rows',async()=>{
  const s=setup('local-models');
  const batches:number[]=[];let count=0;
  s.db.function('count_applied',()=>{count++;return 1;});
  s.db.exec('CREATE TEMP TRIGGER count_insert AFTER INSERT ON usage_raw BEGIN SELECT count_applied(); END');
  const spy=vi.spyOn(s.db,'transaction');
  spy.mockImplementation(((fn:(...args:unknown[])=>unknown)=>{
    const wrapped=(...args:unknown[])=>{const before=count;const result=fn(...args);if(count>before)batches.push(count-before);return result;};
    return original(wrapped);
  }) as typeof s.db.transaction);
  function original(fn:(...args:unknown[])=>unknown) {return Object.getPrototypeOf(s.db).transaction.call(s.db,fn);}
  s.ext.pollUsage.mockResolvedValueOnce({rows:Array.from({length:2500},(_,i)=>row({key:`ext${i}`,source:'local-log',provider:'local-models'})),available:true});
  await s.emit();await s.step();
  expect(s.total()).toBe(250000);expect(Math.max(...batches)).toBeLessThanOrEqual(1000);expect(batches.length).toBeGreaterThanOrEqual(3);
});
it('accepts thread events while a file flush is awaiting IO',async()=>{
  const s=setup();await vi.advanceTimersByTimeAsync(0);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  s.file.flushThread.mockImplementationOnce(async()=>{await gate;return {rows:[],parseErrors:0,commit:vi.fn(),more:undefined};});
  await s.emit();await s.step();
  const event=await s.harness.behavior.emitThreadEvent('thread.created',{thread:{...s.thread,id:'live'}});
  expect(event.errors).toEqual([]);expect(s.db.prepare("SELECT id FROM threads WHERE id='live'").get()).toEqual({id:'live'});
  release();await vi.advanceTimersByTimeAsync(0);await s.step();
  expect(s.harness.logEntries.filter(e=>e.level==='warn')).toEqual([]);
});
it('drains event metadata before reading a transcript',async()=>{
 const s=setup();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 s.events.flushThread.mockResolvedValueOnce({rows:[],candidates:[],touched:true,more:true});
 s.events.flushThread.mockImplementationOnce(async()=>{await gate;return {rows:[],candidates:[],touched:false,more:false};});
 await s.emit();await s.step();expect(s.file.flushThread).not.toHaveBeenCalled();
 release();await vi.advanceTimersByTimeAsync(0);await s.step();expect(s.file.flushThread).toHaveBeenCalled();
});
it('attributes a transcript call after C2 to C2 when its metadata is beyond the 500-event flush limit',async()=>{
 const events:TestEvent[]=[];
 const add=(type:string,at:number,data:unknown={providerThreadId:'s'})=>events.push({id:`e${events.length+1}`,seq:events.length+1,createdAt:at,type,data,scope:{kind:'thread'}});
 const context=(at:number,usedTokens:number)=>add('thread/contextWindowUsage/updated',at,{providerThreadId:'s',contextWindowUsage:{usedTokens,estimated:false}});
 context(100,40000);add('thread/compacted',200);context(300,10000);
 while(events.length<500)add('thread/identity',400);
 context(900,50000);add('thread/compacted',1000);const c2=events.at(-1)!.id;context(1100,12000);
 const s=setup('claude-code',true,true,events);
 s.file.flushThread.mockImplementation(async()=>{
   expect(s.db.prepare('SELECT id FROM compactions WHERE id=?').get(`bbc:${c2}`)).toBeDefined();
   return {rows:[row({key:'before',ts:150}),row({key:'after',ts:1200})],parseErrors:0,commit:vi.fn(),more:false};
 });
 await s.emit();await s.step();await s.step();
 expect(s.db.prepare('SELECT compaction_id,calls_hit,calls_miss FROM compaction_effect').all()).toEqual([{compaction_id:`bbc:${c2}`,calls_hit:1,calls_miss:0}]);
 expect(s.db.prepare("SELECT key FROM compaction_seen WHERE key='after'").get()).toEqual({key:'after'});
});
it('counts file turn one plus last-only fallback turns two through four once (400 tokens)',async()=>{
 const events:TestEvent[]=[];
 for(let turn=2;turn<=4;turn++){
   const base=turn*200000;const count=(n:number)=>({totalTokens:n,inputTokens:n,cachedInputTokens:0,outputTokens:0});
   for(const [type,at,data] of [
     ['turn/started',base,{providerThreadId:'s'}],
     ['thread/tokenUsage/updated',base+1,{providerThreadId:'s',tokenUsage:{total:count(turn*100),last:count(100)}}],
     ['turn/completed',base+2,{providerThreadId:'s'}],
   ] as const)events.push({id:`e${events.length+1}`,seq:events.length+1,createdAt:at,type,data,scope:{kind:'turn',turnId:`t${turn}`}});
 }
 const s=setup('claude-code',true,true,events);
 s.file.flushThread.mockResolvedValue({rows:[row({key:'file-turn-one',ts:100000})],parseErrors:0,commit:vi.fn(),more:false});
 await s.emit();await s.step();expect(s.total()).toBe(400);
 expect(s.db.prepare('SELECT partial FROM thread_cov').get()).toEqual({partial:1});
 expect(s.db.prepare("SELECT flags FROM usage_raw WHERE source='bb-events'").all()).toHaveLength(3);
});
it('marks backfill partial only when the scheduler applies its rows',async()=>{
 const count={totalTokens:300000,inputTokens:300000,cachedInputTokens:0,outputTokens:0};
 const events:TestEvent[]=[{id:'e',seq:1,createdAt:1,type:'thread/tokenUsage/updated',data:{providerThreadId:'s',tokenUsage:{total:count,last:{...count,totalTokens:10000,inputTokens:10000}}},scope:{kind:'thread'}}];
 const s=setup('other',false,false,events);await s.emit();await s.step();
 expect(s.total()).toBe(300000);expect(s.db.prepare('SELECT partial FROM thread_cov').get()).toEqual({partial:1});
});
function initialSnapshot(at=1):TestEvent[] {
 const count=(n:number)=>({totalTokens:n,inputTokens:n,cachedInputTokens:0,outputTokens:0});
 return [{id:'initial',seq:1,createdAt:at,type:'thread/tokenUsage/updated',data:{providerThreadId:'s',tokenUsage:{total:count(10000),last:count(100)}},scope:{kind:'thread'}}];
}
it.each(['claude-code','codex','other'])('recovers the initial 10000-token total for %s with no transcript',async(provider)=>{
 const s=setup(provider,false,false,initialSnapshot());await s.emit();await s.step();
 expect(s.total()).toBe(10000);expect(s.source()).toMatchObject({source:'bb-events'});
 await s.emit();await s.step();expect(s.total()).toBe(10000);
});
it.each(['claude-code','codex'])('keeps %s initial history pending until the ten-minute file deadline',async(provider)=>{
 const s=setup(provider,false,false,initialSnapshot(Date.now()));await s.emit();await s.step();expect(s.total()).toBeNull();
 expect(s.db.prepare("SELECT fresh_in FROM bb_candidate WHERE key GLOB 'bbi:*'").get()).toEqual({fresh_in:10000});
 expect(s.db.prepare('SELECT last_seq FROM bb_cursor').get()).toEqual({last_seq:1});
 await vi.advanceTimersByTimeAsync(600000);expect(s.total()).toBe(10000);
 // A late transcript replaces all fallback history once, including the promoted initial total.
 s.file.locate.mockResolvedValue(true);s.file.flushThread.mockResolvedValue({rows:[row({freshIn:10000,promptTokens:10000,source:provider==='codex'?'codex-file':'claude-file'})],parseErrors:0,commit:vi.fn(),more:false});
 await s.step();expect(s.total()).toBe(10000);
 expect(s.db.prepare("SELECT key FROM bb_candidate WHERE key GLOB 'bbi:*'").all()).toEqual([]);
});
it.each(['claude-code','codex'])('drops the %s initial snapshot when a transcript owns its history',async(provider)=>{
 const s=setup(provider,true,true,initialSnapshot());
 s.file.flushThread.mockResolvedValue({rows:[row({source:provider==='codex'?'codex-file':'claude-file'})],parseErrors:0,commit:vi.fn(),more:false});
 await s.emit();await s.step();expect(s.total()).toBe(100);
 expect(s.db.prepare("SELECT key FROM bb_candidate WHERE key GLOB 'bbi:*'").all()).toEqual([]);
 expect(s.db.prepare("SELECT key FROM usage_raw WHERE source='bb-events'").all()).toEqual([]);
});
it('keeps Antigravity contributions and its durable cursor through an RPC outage',async()=>{
 let available=true;
 const rpc=vi.fn(async(id:string,method:string,input:unknown)=>{
   if(method==='compactions.list')return {items:[]};
   if(id!=='antigravity')return {entries:[],nextCursor:null};
   if(!available)throw Object.assign(new Error('unavailable'),{code:'unknown_method'});
   if((input as {after?:string}).after)return {entries:[],nextCursor:null};
   return {entries:[{id:'one',ts:1,source:'thread',threadId:'t',providerThreadId:'s',model:'m',promptTokens:100,cachedTokens:0,completionTokens:0,reasoningTokens:null}],nextCursor:'one'};
 });
 const s=setup('antigravity',false,true,[],rpc);await s.emit();await s.step();expect(s.total()).toBe(100);
 const removed=vi.spyOn(s.store,'deleteContribution');
 const cursor=()=>s.db.prepare("SELECT cursor FROM ext_cursor WHERE source='antigravity'").get();
 expect(cursor()).toEqual({cursor:'one'});
 available=false;await vi.advanceTimersByTimeAsync(60000);await s.emit();await s.step();
 expect(s.source()).toMatchObject({source:'agy-log'});expect(s.total()).toBe(100);expect(removed).not.toHaveBeenCalled();expect(cursor()).toEqual({cursor:'one'});
 expect(s.db.prepare("SELECT state FROM source_status WHERE source='agy-log'").get()).toEqual({state:'unavailable'});
 available=true;await vi.advanceTimersByTimeAsync(60000);await s.emit();await s.step();
 expect(s.total()).toBe(100);expect(s.source()).toMatchObject({source:'agy-log'});expect(removed).not.toHaveBeenCalled();expect(cursor()).toEqual({cursor:'one'});
 expect(s.db.prepare("SELECT state FROM source_status WHERE source='agy-log'").get()).toEqual({state:'ok'});
});
it('indexes the complete tree before ingestion and backfills newest threads first',async()=>{
 const listed=Array.from({length:202},(_,i)=>makeThreadResponse({id:`tree-${String(i).padStart(3,'0')}`,createdAt:i+1,providerId:'other',environmentId:null,archivedAt:i===201?999:null,parentThreadId:i===200?'tree-000':null,lifecycleOwnerThreadId:i===199?'tree-000':null}));
 const s=setup('other',false,false,undefined,undefined,listed);const order:string[]=[];
 s.events.flushThread.mockImplementation(async id=>{
   expect(s.db.prepare('SELECT COUNT(*) n FROM threads').get()).toEqual({n:202});
   expect(s.db.prepare("SELECT parent_id FROM threads WHERE id='tree-200'").get()).toEqual({parent_id:'tree-000'});
   expect(s.db.prepare("SELECT lifecycle_owner_id FROM threads WHERE id='tree-199'").get()).toEqual({lifecycle_owner_id:'tree-000'});
   order.push(id!);return {rows:[],candidates:[],touched:false};
 });
 await vi.advanceTimersByTimeAsync(0);
 expect(order).toEqual(listed.map(t=>t.id).reverse());
 expect(s.store.getCursor('backfill-progress')).toMatchObject({processedThreads:202,totalThreads:202,done:true,startedAt:1000000});
 expect(s.list.mock.calls.every(([args])=>args?.includeHidden===true && !('projectId' in args!))).toBe(true);
});
it('resumes the fast metadata pass at its own page cursor',async()=>{
 const listed=Array.from({length:130},(_,i)=>makeThreadResponse({id:`resume-${i}`,createdAt:i+1,providerId:'other',environmentId:null}));
 const s=setup('other',false,false,undefined,undefined,listed,true);
 await vi.advanceTimersByTimeAsync(0);
 expect(s.list.mock.calls[0][0]).toMatchObject({offset:100,archived:false});
 expect(s.db.prepare('SELECT COUNT(*) n FROM threads').get()).toEqual({n:130});
 expect(s.store.getCursor('backfill-metadata')).toMatchObject({done:true,total:130});
 expect(s.store.getCursor('backfill-progress')).toMatchObject({processedThreads:130,totalThreads:130,done:true});
});
it('drains 10000 background events in five scheduler flushes, without a new live event',async()=>{
 const history:TestEvent[]=Array.from({length:10000},(_,i)=>({id:`old-${i}`,seq:i+1,createdAt:i+1,type:'thread/identity',data:{providerThreadId:'session'},scope:{kind:'thread'}}));
 const listed=[makeThreadResponse({id:'t',providerId:'claude-code',createdAt:1,environmentId:null})];
 const s=setup('claude-code',true,true,history,undefined,listed);
 const flush=vi.spyOn(s.actualEvents!,'flushThread');
 s.file.flushThread.mockResolvedValue({rows:[row()],parseErrors:0,commit:vi.fn(),more:false});
 await vi.advanceTimersByTimeAsync(0);
 expect(flush).toHaveBeenCalledTimes(20); // Four bounded 500-event calls per scheduler flush.
 expect(s.db.prepare('SELECT last_seq FROM bb_cursor').get()).toEqual({last_seq:10000});
 expect(s.file.flushThread).toHaveBeenCalledTimes(1);expect(s.total()).toBe(100);
 expect(s.store.getCursor('backfill-progress')).toMatchObject({done:true,processedThreads:1});
});
it('passes all provider sessions to the file source when a new identity arrives later',async()=>{
 const events:TestEvent[]=[{id:'one',seq:1,createdAt:1,type:'thread/identity',data:{providerThreadId:'first'},scope:{kind:'thread'}}];
 const s=setup('claude-code',true,true,events);await s.emit();await s.step();
 expect(s.file.flushThread.mock.calls.at(-1)![0]).toMatchObject({providerThreadIds:['first']});
 events.push({id:'two',seq:2,createdAt:2,type:'thread/identity',data:{providerThreadId:'second'},scope:{kind:'thread'}});
 await s.emit();await s.step();expect(s.file.flushThread.mock.calls.at(-1)![0]).toMatchObject({providerThreadIds:['first','second']});
});
it('invalidates an active watchlist every five minutes and stops when it becomes empty',async()=>{
 const s=setup('other');await vi.advanceTimersByTimeAsync(5000);s.scheduler.noteWatchlist(true);
 const before=s.harness.experimental_rpcInvalidations.length;
 await vi.advanceTimersByTimeAsync(299999);expect(s.harness.experimental_rpcInvalidations).toHaveLength(before);
 await vi.advanceTimersByTimeAsync(1);expect(s.harness.experimental_rpcInvalidations).toHaveLength(before+1);
 s.scheduler.noteWatchlist(false);await vi.advanceTimersByTimeAsync(300000);expect(s.harness.experimental_rpcInvalidations).toHaveLength(before+1);
});
it('counts a Codex session once across append, archive move, compression and deletion',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tokenomos-'));
  try {
    const date=join(dir,'sessions','2026','11','12'),archive=join(dir,'archive');mkdirSync(date,{recursive:true});mkdirSync(archive);
    const session='01a10000-0000-7000-8000-000000000001',name=`rollout-root-${session}.jsonl`,path=join(date,name),archived=join(archive,name);
    const content=readFileSync(join(import.meta.dirname,'fixtures','codex-root.jsonl'),'utf8'),record=JSON.parse(content.trimEnd().split('\n').at(-1)!);
    writeFileSync(path,content);writeFileSync(join(date,'rollout-child.jsonl'),readFileSync(join(import.meta.dirname,'fixtures','codex-child.jsonl')));
    const s=setup('codex',true,true,undefined,undefined,undefined,false,dir);
    s.db.prepare("INSERT INTO provider_session VALUES (?, 't')").run(session);
    const calls=()=>(s.db.prepare('SELECT COUNT(*) n FROM usage_raw').get() as {n:number}).n;
    const cursors=()=>(s.db.prepare("SELECT path FROM file_cursor WHERE path LIKE '%rollout-root%'").all() as {path:string}[]).map(r=>r.path);
    const until=async(check:()=>void)=>{await s.emit();await vi.waitFor(async()=>{await s.step();check();},{timeout:5000,interval:20});};
    await until(()=>expect(calls()).toBe(2));
    record.payload.response_id+='-new';record.timestamp=new Date(Date.parse(record.timestamp)+1000).toISOString();
    appendFileSync(path,JSON.stringify(record)+'\n');await until(()=>expect(calls()).toBe(3));
    renameSync(path,archived);await until(()=>expect(cursors()).toEqual([archived]));expect(calls()).toBe(3);
    writeFileSync(archived+'.zst',zstdCompressSync(readFileSync(archived)));unlinkSync(archived);
    await until(()=>expect(cursors()).toEqual([archived+'.zst']));expect(calls()).toBe(3);
    unlinkSync(archived+'.zst');await until(()=>expect(s.db.prepare("SELECT 1 FROM codex_index WHERE rollout_path LIKE '%rollout-root%'").get()).toBeUndefined());
    expect(calls()).toBe(3);expect((s.db.prepare('SELECT SUM(calls) n FROM thread_tokens').get() as {n:number}).n).toBe(3);
    await dispose?.();dispose=undefined;
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
it('reads one session through its own indexes and resumes candidates after an interruption at 1000 rows',async()=>{
  const s=setup('other');await vi.advanceTimersByTimeAsync(0);
  const insert=s.db.prepare("INSERT INTO bb_candidate(key,ts,thread_id,fresh_in,source) VALUES (?,?,?,100,'bb-events')");
  s.db.transaction(()=>{for(let i=0;i<1500;i++)insert.run(`c${String(i).padStart(4,'0')}`,900_000+i,'t');for(let i=0;i<50;i++)insert.run(`other${i}`,1,`x${i}`);})();
  for(const session of ['s2','s1'])s.db.prepare("INSERT INTO provider_session VALUES (?, 't')").run(session);
  let interrupted=false;
  s.events.onRowsApplied.mockImplementation((...args:unknown[])=>{if(!interrupted&&(args[0] as UsageRow[]).some(r=>r.key==='c1000')){interrupted=true;throw new Error('interrupted');}});
  const prepare=vi.spyOn(s.db,'prepare');
  const calls=()=>s.db.prepare('SELECT COUNT(*) n, MAX(key) last FROM usage_raw').get();
  await s.emit();await s.step();expect(calls()).toEqual({n:1000,last:'c0999'});
  await s.step();expect(calls()).toEqual({n:1500,last:'c1499'});expect(s.total()).toBe(150_000);
  const queries=[...new Set(prepare.mock.calls.map(c=>String(c[0])).filter(sql=>/^SELECT .*(FROM provider_session WHERE thread_id|FROM bb_candidate (b )?WHERE thread_id)/.test(sql)))];
  prepare.mockRestore();
  const plan=(sql:string)=>(s.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...(sql.includes('key>?')?['t','']:['t'])) as {detail:string}[]).map(p=>p.detail);
  expect(queries.map(sql=>plan(sql)[0]).sort()).toEqual([
    'SEARCH b USING INDEX bb_candidate_thread_key (thread_id=? AND key>?)',
    'SEARCH bb_candidate USING INDEX bb_candidate_thread_key (thread_id=?)',
    'SEARCH provider_session USING INDEX provider_session_thread (thread_id=?)',
  ]);
  expect(queries.flatMap(plan).filter(step=>/SCAN|TEMP B-TREE/.test(step))).toEqual([]);
  const rowsOf=(part:string)=>s.db.prepare(queries.find(sql=>sql.includes(part))!).all('t');
  expect(rowsOf('FROM provider_session')).toEqual([{provider_thread_id:'s2'},{provider_thread_id:'s1'}]);
  expect(rowsOf('MIN(ts)')).toEqual([{first:900_000}]);
});
it('degrades on stored turns without file usage and returns to the file when usage arrives late',async()=>{
  const s=setup();await vi.advanceTimersByTimeAsync(0);
  const real=createBbEvents({db:s.db,store:s.store,sdk:s.bb.sdk,log:s.bb.log});
  s.events.coverage.mockImplementation((...args:unknown[])=>real.coverage(args[0] as string));
  const turn=s.db.prepare("INSERT INTO turns(thread_id,turn_id,started_at,completed_at,reported_usage) VALUES ('t',?,?,?,1)");
  for(const i of [1,2,3])turn.run(`u${i}`,i*200_000,i*200_000+10);
  await s.emit();await s.step();expect(s.source()).toMatchObject({source:'claude-file',state:'degraded'});
  const at=Date.now()+200_000;turn.run('late',at-10,at+10);
  s.file.flushThread.mockResolvedValueOnce({rows:[row({key:'late',ts:at})],parseErrors:0,commit:vi.fn(),more:undefined});
  await s.emit();await s.step();expect(s.source()).toMatchObject({source:'claude-file',state:'ok'});
  expect(await real.coverage('t')).toMatchObject({uncoveredStreak:0,lastCoveredTurnStart:at-10});
});
