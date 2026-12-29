import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakePluginHost, makeQueueEntry, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { INSTRUCTIONS, buildReplyMessage } from './server';
import { ITEMS_TAG, COUNTS_TAG, POOLS_TAG, QUEUE_TAG, RECIPIENTS_TAG, RECIPIENTS_THROTTLE_MS, inputs, rpcContract } from './contract';
import { createDriver } from './driver';
import { migrations } from './schema';
import { applyEvents } from './ingest';
import Database from 'better-sqlite3';
const cleanup: (()=>Promise<void>)[]=[];
afterEach(async()=>{for (const dispose of cleanup.splice(0)) await dispose(); vi.useRealTimers();});
function setup(send = vi.fn(async (_args:unknown): Promise<{ok:true; delivery:'sent'|'queued'}> => ({ok:true,delivery:'sent'})), list:(args:any)=>Promise<any[]> = async()=>[]) {
 const host=createFakePluginHost({pluginId:'agent-hub',sdk:{threads:{list,get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'p',title:'Thread title'}),events:{list:async()=>[]},queue:{list:async()=>[]},send},projects:{list:async()=>[]}}});
 plugin(host.bb); cleanup.push(()=>host.harness.lifecycle.dispose());
 return {...host,db:host.bb.storage.database(),send};
}
function seed(db:Database.Database,id='ans_one',kind='for_me',thread='t') {
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,created_at,updated_at) VALUES (?,?,?,?,?,1,1)").run(id,kind,thread,kind==='mine'?'waiting':kind==='saved'?'saved':'open','Question');
}
const deferred=<T>()=>{let resolve!:(v:T)=>void; const promise=new Promise<T>(r=>resolve=r); return {promise,resolve};};
describe('server',()=>{
 it('reports retention status in both CLI forms after the scheduled pass',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(1800000000000); const {harness}=setup();
  const read=async(json:boolean)=>JSON.parse((await harness.behavior.runCli(json ? ['status','--json'] : ['status'])).stdout);
  expect((await read(false)).retention).toBeNull(); expect((await read(true)).retention).toBeNull();
  await vi.advanceTimersByTimeAsync(60001);
  expect((await read(false)).retention).toEqual({completedAt:1800000060000,cutoff:1800000060000-90*86400000,deleted:0});
  expect(await read(true)).toEqual(await read(false));
 });

 it('caches display metadata across list and recipients with independent TTLs',async()=>{
  const {harness,db}=setup(); seed(db,'ans_cache','mine');
  db.prepare("UPDATE items SET project_id='p'").run();
  const threads=vi.fn(async()=>[makeThreadResponse({id:'t',title:'T',projectId:'p'})]);
  const projects=vi.fn(async()=>[{id:'p',name:'P'}]);
  harness.sdk.stub('threads.list',threads); harness.sdk.stub('projects.list',projects as any);
  const now=vi.spyOn(Date,'now').mockReturnValue(100000);
  try {
   await harness.behavior.callRpc('list',{view:'all'}); await harness.behavior.callRpc('recipients',{});
   expect(threads).toHaveBeenCalledTimes(1); expect(projects).toHaveBeenCalledTimes(1);
   now.mockReturnValue(130001); await harness.behavior.callRpc('recipients',{});
   expect(threads).toHaveBeenCalledTimes(2); expect(projects).toHaveBeenCalledTimes(1);
   now.mockReturnValue(160001); await harness.behavior.callRpc('list',{view:'all'});
   expect(threads).toHaveBeenCalledTimes(3); expect(projects).toHaveBeenCalledTimes(2);
   db.prepare("UPDATE items SET status='answered',answer='A',answered_at=1").run();
   threads.mockImplementation(async()=>[makeThreadResponse({id:'t',lastReadAt:10})]);
   expect((await harness.behavior.callRpc('recipients',{}) as any).recipients[0].unread).toBe(0);
   expect(threads).toHaveBeenCalledTimes(4);
  } finally {now.mockRestore();}
 });
 describe('archived chat',()=>{
  const archived=()=>{const r=setup(); seed(r.db,'ans_old','mine','t'); seed(r.db,'ans_old2','mine','t'); r.db.prepare("UPDATE items SET status='answered',answer='a',answered_at=1").run(); r.db.prepare("INSERT INTO archived_threads VALUES ('t')").run(); return r;};
  const unread=(db:Database.Database)=>db.prepare("SELECT id FROM items WHERE read_at IS NULL ORDER BY id").all().map((r:any)=>r.id);
  it('marks a row read by id, so it stops being the New divider at every open',async()=>{
   const {harness,db}=archived(); await harness.behavior.callRpc('markRead',{ids:['ans_old']}); expect(unread(db)).toEqual(['ans_old2']);
  });
  it('marks its rows read by thread',async()=>{
   const {harness,db}=archived(); await harness.behavior.callRpc('markRead',{all:true,threadId:'t'}); expect(unread(db)).toEqual([]);
  });
  it('stays out of the counts, keeps the first read time, and does not come back in the badge after an unarchive',async()=>{
   const {harness,db}=archived(); expect((await harness.behavior.callRpc('counts',{}) as any).unread).toBe(0);
   await harness.behavior.callRpc('markRead',{ids:['ans_old']}); const first=db.prepare("SELECT read_at FROM items WHERE id='ans_old'").get();
   await new Promise(r=>setTimeout(r,5)); await harness.behavior.callRpc('markRead',{ids:['ans_old']}); expect(db.prepare("SELECT read_at FROM items WHERE id='ans_old'").get()).toEqual(first);
   await harness.behavior.callRpc('markRead',{all:true,threadId:'t'}); db.prepare("DELETE FROM archived_threads").run();
   expect((await harness.behavior.callRpc('counts',{}) as any).unread).toBe(0);
  });
  it('is left alone by Mark all read, and the read guard differs from the attention rule only by the archived clause',async()=>{
   const {harness,db}=archived(); await harness.behavior.callRpc('markRead',{all:true}); expect(unread(db)).toEqual(['ans_old','ans_old2']);
   db.prepare("DELETE FROM archived_threads").run(); seed(db,'ans_sub','update','s'); db.prepare("INSERT INTO sub_threads VALUES ('s')").run(); db.prepare("UPDATE items SET status='answered',answer='a' WHERE id='ans_sub'").run();
   await harness.behavior.callRpc('markRead',{ids:['ans_sub']}); expect(unread(db)).toContain('ans_sub');
  });
 });
 it('clears bb\'s unread mark when a thread has nothing left unread in Answers, and restores it on undo',async()=>{
  const {harness,db}=setup(), read=vi.fn(async(_a:unknown)=>({})), unread=vi.fn(async(_a:unknown)=>({}));
  harness.sdk.stub('threads.markRead',read as any); harness.sdk.stub('threads.markUnread',unread as any);
  seed(db,'ans_x','for_me','t'); seed(db,'ans_y','for_me','t'); seed(db,'ans_z','for_me','u'); db.prepare("UPDATE items SET kind='mine',status='answered',answer='a'").run();
  await harness.behavior.callRpc('markRead',{ids:['ans_x']}); expect(read).not.toHaveBeenCalled();
  await harness.behavior.callRpc('markRead',{ids:['ans_y']}); expect(read).toHaveBeenCalledWith({threadId:'t'});
  const all=await harness.behavior.callRpc('markRead',{all:true}) as any; expect(read).toHaveBeenLastCalledWith({threadId:'u'});
  await harness.behavior.callRpc('undoRead',{batch:all.batch}); await vi.waitFor(()=>expect(unread).toHaveBeenCalledWith({threadId:'u'}));
 });
 it('marks replies and failed turns in a group, synchronizes only changed threads, and undoes groups independently',async()=>{
  const {harness,db}=setup(), call=harness.behavior.callRpc, read=vi.fn(async(_a:unknown)=>({}));
  harness.sdk.stub('threads.markRead',read as any);
  for (const [id,thread] of [['ans_a','a'],['ans_sub','sub'],['ans_b','b']]) { seed(db,id,'mine',thread); db.prepare("UPDATE items SET status='answered',answer='a' WHERE id=?").run(id); }
  seed(db,'ans_question','for_me','a'); seed(db,'ans_failure','mine','a'); seed(db,'ans_failed_only','mine','c');
  db.prepare("UPDATE items SET failed_at=1 WHERE id IN ('ans_failure','ans_failed_only')").run();
  const before=await call('recipients',{}) as any;
  expect(before.readableMessages).toMatchObject({a:2,sub:1,b:1,c:1});
  const first=await call('markThreadsRead',{threadIds:['a','sub','c','quiet']}) as any;
  expect(first.count).toBe(4);
  expect(db.prepare('SELECT id FROM items WHERE read_at IS NULL ORDER BY id').all()).toEqual([{id:'ans_b'},{id:'ans_question'}]);
  expect(read.mock.calls.map(([arg]:any[])=>arg.threadId).sort()).toEqual(['c','sub']); // a has an open question; quiet had no changed items.
  const second=await call('markThreadsRead',{threadIds:['b']}) as any;
  expect(second.count).toBe(1);
  expect(await call('undoRead',{batch:first.batch})).toEqual({ok:true,count:4});
  expect(db.prepare('SELECT id FROM items WHERE read_at IS NULL ORDER BY id').all()).toEqual([{id:'ans_a'},{id:'ans_failed_only'},{id:'ans_failure'},{id:'ans_question'},{id:'ans_sub'}]);
  expect(await call('undoRead',{batch:second.batch})).toEqual({ok:true,count:1});
 });
 it('marks answers read when the thread was read in bb after they arrived',async()=>{
  const {harness,db}=setup();
  seed(db,'ans_old','mine','t'); seed(db,'ans_new','mine','t');
  db.prepare("UPDATE items SET status='answered',answer='a',answered_at=? WHERE id=?").run(1000,'ans_old');
  db.prepare("UPDATE items SET status='answered',answer='b',answered_at=? WHERE id=?").run(3000,'ans_new');
  harness.sdk.stub('threads.list',async()=>[makeThreadResponse({id:'t',title:'T',lastReadAt:2000} as any)]);
  const result=await harness.behavior.callRpc('recipients',{}) as any;
  expect(result.recipients[0].unread).toBe(1);
  expect(db.prepare("SELECT id FROM items WHERE read_at IS NOT NULL").all()).toEqual([{id:'ans_old'}]);
 });
 it('does not take bb marking a thread read on a send (a queued message going out at turn end) as the owner reading it',async()=>{
  const {harness,db}=setup();
  seed(db,'ans_new','mine','t'); db.prepare("UPDATE items SET status='answered',answer='b',answered_at=? WHERE id=?").run(3000,'ans_new');
  harness.sdk.stub('threads.list',async()=>[makeThreadResponse({id:'t',title:'T',lastReadAt:5001} as any)]);
  harness.sdk.stub('threads.events.list',async()=>[{seq:9,createdAt:5000,type:'client/turn/requested',data:{initiator:'user'}}] as any);
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients[0].unread).toBe(1);
  expect(db.prepare("SELECT id FROM items WHERE read_at IS NOT NULL").all()).toEqual([]);
  // A real read in bb later still counts.
  harness.sdk.stub('threads.list',async()=>[makeThreadResponse({id:'t',title:'T',lastReadAt:9000} as any)]);
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients[0].unread).toBe(0);
 });
 it('reconciles bb reads of a sub-session through recipients alone, minding the send-time guard',async()=>{
  const {harness,db}=setup();
  db.prepare("INSERT INTO sub_threads VALUES ('s')").run(); seed(db,'ans_sub','mine','s');
  db.prepare("UPDATE items SET status='answered',answer='b',answered_at=3000 WHERE id='ans_sub'").run();
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds.map((id:string)=>makeThreadResponse({id,lastReadAt:5001} as any)));
  harness.sdk.stub('threads.events.list',async()=>[{seq:9,createdAt:5000,type:'client/turn/requested',data:{initiator:'user'}}] as any);
  expect(await harness.behavior.callRpc('recipients',{})).toMatchObject({recipients:[],subUnread:{s:1}});
  expect((await harness.behavior.callRpc('counts',{}) as any).inbox).toBe(1);
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds.map((id:string)=>makeThreadResponse({id,lastReadAt:9000} as any)));
  expect((await harness.behavior.callRpc('recipients',{}) as any).subUnread).toEqual({});
  expect((await harness.behavior.callRpc('counts',{}) as any).inbox).toBe(0);
 });
 it('counts only the owner\'s own replies in a sub-session, not its spawn brief, asks or background',async()=>{
  const {harness,db}=setup();
  db.prepare("INSERT INTO sub_threads VALUES ('s')").run();
  seed(db,'ans_brief','mine','s'); seed(db,'ans_own','mine','s'); seed(db,'ans_ask','for_me','s'); seed(db,'ans_bg','update','s');
  db.prepare("UPDATE items SET status='answered',answer='a',answered_at=3000,read_at=NULL WHERE kind IN ('mine','update')").run();
  db.prepare("UPDATE items SET spawned=1,read_at=NULL WHERE id='ans_brief'").run();
  expect(db.prepare('SELECT id FROM items WHERE read_at IS NULL ORDER BY id').all()).toEqual([{id:'ans_ask'},{id:'ans_own'}]);
  harness.sdk.stub('threads.list',async()=>[]);
  expect((await harness.behavior.callRpc('recipients',{}) as any).subUnread).toEqual({s:1});
 });
 it('validates every RPC boundary and tags both reads',async()=>{
  const {harness}=setup();
  for (const [name,input] of Object.entries({list:{view:'wrong'},counts:{extra:1},markRead:{ids:['bad']},setPinned:{id:'ans_a',pinned:1},setDismissed:{id:'bad',dismissed:true},reply:{id:'ans_a',text:'x'.repeat(8001)},save:{threadId:'t',seq:-1,role:'user',text:'x'}})) await expect(harness.behavior.callRpc(name,input)).rejects.toThrow();
  expect(inputs.list.safeParse({view:'all',limit:51}).success).toBe(false);
  expect(inputs.reply.safeParse({id:'ans_a',text:' '}).success).toBe(false);
  expect(rpcContract.list.tags).toBeDefined(); expect(rpcContract.counts.tags).toBeDefined();
  expect(INSTRUCTIONS.length).toBeLessThanOrEqual(800);
 });
 it('orders a conversation by latest activity, so a late answer pages in at its answer time',async()=>{
  const {harness,db}=setup();
  seed(db,'ans_q','mine'); seed(db,'ans_u','update'); seed(db,'ans_n');
  db.prepare("UPDATE items SET status='answered',answer='late',answered_at=30 WHERE id='ans_q'").run();
  db.prepare("UPDATE items SET created_at=20 WHERE id='ans_u'").run(); db.prepare("UPDATE items SET created_at=10 WHERE id='ans_n'").run();
  const first=await harness.behavior.callRpc('list',{view:'all',threadId:'t',order:'activity',limit:2}) as any;
  expect(first.items.map((i:any)=>i.id)).toEqual(['ans_q','ans_u']); expect(first.items[0]).toMatchObject({createdAt:1,answeredAt:30}); expect(first.nextCursor).toBe('20|ans_u');
  const next=await harness.behavior.callRpc('list',{view:'all',threadId:'t',order:'activity',limit:2,cursor:first.nextCursor}) as any;
  expect(next.items.map((i:any)=>i.id)).toEqual(['ans_n']); expect(next.nextCursor).toBeNull();
  expect((await harness.behavior.callRpc('list',{view:'all',threadId:'t'}) as any).items.map((i:any)=>i.id)).toEqual(['ans_u','ans_n','ans_q']);
 });
 it('lists with filters, stable pagination, titles, counts and orthogonal flags',async()=>{
  const {harness,db}=setup();
  harness.sdk.stub('threads.list',async()=>[makeThreadResponse({id:'t',title:'Thread title'})]);
  seed(db,'ans_a','mine'); seed(db,'ans_b','mine'); seed(db,'ans_c');
  db.prepare("UPDATE items SET status='answered',answer='answer' WHERE id IN ('ans_a','ans_b')").run();
  // unread mirrors the Inbox: the open agent question ans_c is included.
  const first=await harness.behavior.callRpc('list',{view:'unread',limit:2}) as any;
  expect(first.items.map((i:any)=>i.id)).toEqual(['ans_c','ans_b']); expect(first.items[1]).toMatchObject({threadTitle:'Thread title'});
  const next=await harness.behavior.callRpc('list',{view:'unread',limit:2,cursor:first.nextCursor}) as any;
  expect(next.items[0].id).toBe('ans_a'); expect(next.nextCursor).toBeNull();
  expect(await harness.behavior.callRpc('counts',{})).toEqual({unread:2,waiting:0,forMe:1,inbox:3});
  await harness.behavior.callRpc('setDismissed',{id:'ans_b',dismissed:true});
  await harness.behavior.callRpc('setPinned',{id:'ans_b',pinned:true});
  expect((await harness.behavior.callRpc('list',{view:'pinned'}) as any).items).toHaveLength(1);
  await harness.behavior.callRpc('markRead',{all:true,threadId:'other'});
  expect((await harness.behavior.callRpc('counts',{}) as any).unread).toBe(1);
  await harness.behavior.callRpc('markRead',{ids:['ans_a']});
  expect(await harness.behavior.callRpc('counts',{})).toEqual({unread:0,waiting:0,forMe:1,inbox:1});
  expect(db.prepare("SELECT status FROM items WHERE id='ans_b'").get()).toEqual({status:'answered'});
 });
 it('checks calling thread and kind for id-taking tools and requires an active turn',async()=>{
  const {harness,db}=setup(); seed(db,'ans_mine','mine','t'); seed(db,'ans_saved','saved','t');
  const call=(name:string,p:object,threadId='t')=>harness.behavior.callAgentTool(name,p,{threadId,projectId:'p'});
  for (const method of ['defer','resolve']) {
    await expect(call('agent_hub_'+method,{id:'ans_mine'},'other')).rejects.toThrow('calling thread');
    await expect(call('agent_hub_'+method,{id:'ans_saved'})).rejects.toThrow('calling thread');
  }
  await expect(call('agent_hub_resolve',{id:'ans_mine'})).rejects.toThrow('no active turn');
  await call('agent_hub_defer',{note:'later'});
  expect(db.prepare("SELECT status,note FROM items WHERE id='ans_mine'").get()).toEqual({status:'deferred',note:'later'});
  db.prepare("UPDATE threads_state SET active_turn_id='turn' WHERE thread_id='t'").run();
  await call('agent_hub_resolve',{id:'ans_mine'});
  expect(db.prepare("SELECT resolve_turn_id FROM items WHERE id='ans_mine'").get()).toEqual({resolve_turn_id:'turn'});
  await call('agent_hub_report',{}); await call('agent_hub_report',{});
  expect(db.prepare("SELECT turn_id,report FROM turn_updates WHERE thread_id='t'").all()).toEqual([{turn_id:'turn',report:1}]);
  const list=await call('agent_hub_list',{}); expect(String(list)).toContain('ans_mine'); expect(String(list).length).toBeLessThanOrEqual(2000);
  const id=await call('agent_hub_ask',{question:'Small question'});
  expect(db.prepare('SELECT kind,status FROM items WHERE id=?').get(id)).toEqual({kind:'for_me',status:'open'});
  // The turn counts as asked through Agent Hub without waiting for the tool call's own event.
  expect(db.prepare("SELECT asked FROM turn_updates WHERE thread_id='t' AND turn_id='turn'").get()).toEqual({asked:1});
  expect(String(await call('agent_hub_list',{}))).toContain(`Your open questions to the user:\n${id} `);
  await expect(harness.behavior.callAgentTool('agent_hub_withdraw',{id,reason:'x'},{threadId:'other'})).rejects.toThrow('open question not found');
  await expect(call('agent_hub_withdraw',{id:'ans_mine',reason:'x'})).rejects.toThrow('open question not found');
  db.prepare('UPDATE items SET notify_state=1 WHERE id=?').run(id);
  await call('agent_hub_withdraw',{id,reason:' Found it '});
  expect(db.prepare('SELECT status,answer_source,note,notify_state,dismissed_at IS NOT NULL AS gone FROM items WHERE id=?').get(id)).toEqual({status:'open',answer_source:'agent',note:'Found it',notify_state:0,gone:1});
  expect(String(await call('agent_hub_list',{}))).not.toContain(id);
  await expect(call('agent_hub_withdraw',{id,reason:'again'})).rejects.toThrow('already answered or withdrawn');
 });
 it('registers only the agent_hub_* tools',()=>{
  const {harness}=setup(), names=harness.inspection.registrations.agentTools.map(t=>t.name);
  expect(names.filter(n=>/^(agent_hub|answers)_/.test(n)).sort()).toEqual(['ask','defer','list','report','resolve','withdraw'].map(m=>'agent_hub_'+m));
 });
 it('defers and resolves the owner messages of one turn together, so its reply is not an answer to one and an interim to another',async()=>{
  const {harness,db}=setup(); seed(db,'ans_q','mine','t'); seed(db,'ans_steer','mine','t'); seed(db,'ans_other','mine','t');
  db.prepare("UPDATE items SET turn_id='u',question_seq=CASE id WHEN 'ans_q' THEN 1 ELSE 2 END WHERE id IN ('ans_q','ans_steer')").run();
  db.prepare("UPDATE items SET turn_id='v',question_seq=0 WHERE id='ans_other'").run();
  const call=(name:string,p:object)=>harness.behavior.callAgentTool(name,p,{threadId:'t',projectId:'p'});
  await call('agent_hub_defer',{id:'ans_steer'});
  expect(db.prepare("SELECT id,status FROM items ORDER BY id").all()).toEqual([{id:'ans_other',status:'waiting'},{id:'ans_q',status:'deferred'},{id:'ans_steer',status:'deferred'}]);
  db.prepare("UPDATE threads_state SET active_turn_id='w' WHERE thread_id='t'").run();
  await call('agent_hub_resolve',{id:'ans_q'});
  expect(db.prepare("SELECT id,resolve_turn_id FROM items ORDER BY id").all()).toEqual([{id:'ans_other',resolve_turn_id:null},{id:'ans_q',resolve_turn_id:'w'},{id:'ans_steer',resolve_turn_id:'w'}]);
 });
 it('rejects concurrent and second for_me replies, exposing queued delivery',async()=>{
  const gate=deferred<{ok:true;delivery:'queued'}>(); const entered=deferred<void>();
  const send=vi.fn(async(_args:unknown)=>{entered.resolve(); return gate.promise;});
  const {harness,db}=setup(send as any); seed(db);
  const first=harness.behavior.callRpc('reply',{id:'ans_one',text:'response'}); await entered.promise;
  await expect(harness.behavior.callRpc('reply',{id:'ans_one',text:'duplicate'})).rejects.toThrow('already sending');
  expect(db.prepare('SELECT status FROM items').get()).toEqual({status:'open'});
  gate.resolve({ok:true,delivery:'queued'}); expect(await first).toEqual({delivery:'queued'});
  await expect(harness.behavior.callRpc('reply',{id:'ans_one',text:'duplicate'})).rejects.toThrow('already replied');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({threadId:'t',mode:'queue-if-active',input:[{type:'text',text:'> Question\n\nresponse',mentions:[]}]});
 });
 it('suggests reading the queue for an open question after one minute only in ask, never in the list', async({onTestFinished})=>{
  const {harness,db} = setup();
  const now = 1_800_000_000_000;
  const time = vi.spyOn(Date,'now').mockReturnValue(now);
  onTestFinished(() => { time.mockRestore(); });
  seed(db,'ans_earlier');
  const setTime = db.prepare("UPDATE items SET created_at=? WHERE id='ans_earlier'");
  setTime.run(now-59_999);
  const tool = (name:string, input:object = {}) => harness.behavior.callAgentTool(name,input,{threadId:'t'});
  expect(String(await tool('agent_hub_list'))).not.toContain('bb thread queue list');
  setTime.run(now-60_000);
  const listQueue = vi.fn(async()=>[]);
  harness.sdk.stub('threads.queuedMessages.list',listQueue);
  const open = String(await tool('agent_hub_list'));
  expect(open).toContain('ans_earlier open 60s Question');
  expect(open).not.toContain('bb thread queue list');
  expect(listQueue).not.toHaveBeenCalled();
  const ask = String(await tool('agent_hub_ask',{question:'One more question?'}));
  expect(ask.split('\n')[0]).toMatch(/^ans_[\w-]+$/);
  expect(ask).toContain('`bb thread queue list t --json`');
 });
 it('stamps owner replies and keeps confirmed and unconfirmed delivery distinct', async({onTestFinished})=>{
  const send = vi.fn(async()=>({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_direct'}}));
  const {harness,db} = setup(send as any);
  seed(db,'ans_direct');
  seed(db,'ans_open');
  db.prepare('UPDATE items SET created_at=100 WHERE id=?').run('ans_open');
  const call = (name:string, input:object) => harness.behavior.callRpc(name,input) as Promise<any>;
  const list = () => harness.behavior.callAgentTool('agent_hub_list',{}, {threadId:'t'});
  const acceptedAt = 1_800_000_000_000;
  const time = vi.spyOn(Date,'now').mockReturnValue(acceptedAt);
  onTestFinished(() => { time.mockRestore(); });
  await call('reply',{id:'ans_direct',text:'Yes'});
  const data = await call('list',{threadId:'t',view:'all',order:'activity'});
  expect(data.items.map((row:any)=>row.id)).toEqual(['ans_direct','ans_open']);
  expect(data.items[0].answeredAt).toBeGreaterThan(100);
  expect(data.items[0].answeredAt).toBe(data.items[0].updatedAt);
  expect(JSON.parse((await harness.behavior.runCli(['digest','--json'])).stdout).newAnswers.total).toBe(0);
  const row = makeQueueEntry({id:'qmsg_direct',threadId:'t',content:[{type:'text',text:'> Question\n\nYes',mentions:[]}],waitingOn:{kind:'thread-busy'}});
  db.prepare("UPDATE items SET created_at=? WHERE id='ans_open'").run(acceptedAt+59_999);
  harness.sdk.stub('threads.queuedMessages.list',async()=>[row] as any);
  time.mockReturnValue(acceptedAt+59_999);
  const fresh = String(await list());
  expect(fresh).toContain('Owner answered; delivery pending:\nans_direct [queue ID: qmsg_direct]');
  expect(fresh).not.toContain('reply waiting for delivery');
  time.mockReturnValue(acceptedAt+60_000);
  const late = String(await list());
  expect(late).toContain('ans_direct [queue ID: qmsg_direct] Question\n  reply waiting for delivery: "Yes"');
  expect(late).not.toContain('bb thread queue list');
  harness.sdk.stub('threads.queuedMessages.list',async()=>[{...row,id:'qmsg_other',originPluginId:'work-board'},{...row,threadId:'other'}] as any);
  const unrelated = String(await list());
  expect(unrelated).not.toContain('[queue ID:');
  expect(unrelated).not.toContain('bb thread queue list');
  harness.sdk.stub('threads.queuedMessages.list',async()=>{throw new Error('offline');});
  const unavailable = String(await list());
  expect(unavailable).toContain('Owner answered; delivery unconfirmed:\nans_direct');
  expect(unavailable).toContain('Your open questions to the user:\nans_open');
  expect(unavailable).not.toContain('bb thread queue list');
  expect(unavailable).not.toContain('[queue ID:');
  expect(unavailable).not.toContain('Yes');
  harness.sdk.stub('threads.queuedMessages.list',async()=>[]);
  const gone = String(await list());
  expect(gone).toContain('Owner answered; no longer in the queue (delivered or removed):\nans_direct Question');
  expect(gone).not.toContain('Yes');
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_direct',threadId:'t'}} as any);
  expect(db.prepare("SELECT owner_answer_queue_id FROM items WHERE id='ans_direct'").get()).toEqual({owner_answer_queue_id:null});
 });
 it('does not present a draft or a scheduled reply as an immediate pending answer', async()=>{
  const send = vi.fn(async()=>({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_held'}}));
  const {harness,db} = setup(send as any);
  seed(db,'ans_draft');
  seed(db,'ans_scheduled');
  await harness.behavior.callRpc('reply',{id:'ans_draft',text:'Yes',send:{mode:'draft'}});
  await harness.behavior.callRpc('reply',{id:'ans_scheduled',text:'Yes',send:{mode:'queue',sendAt:Date.now()+60_000}});
  expect(db.prepare('SELECT id,answered_at,owner_answer_queue_id FROM items ORDER BY id').all()).toEqual([
    {id:'ans_draft',answered_at:null,owner_answer_queue_id:null},
    {id:'ans_scheduled',answered_at:expect.any(Number),owner_answer_queue_id:null},
  ]);
  const listQueue = vi.fn(async()=>[{id:'qmsg_held'}] as any);
  harness.sdk.stub('threads.queuedMessages.list',listQueue);
  expect(String(await harness.behavior.callAgentTool('agent_hub_list',{}, {threadId:'t'}))).not.toContain('delivery pending');
  expect(listQueue).not.toHaveBeenCalled();
 });
 it('shares one live queue row across owner replies sent as a pool', async()=>{
  const send = vi.fn(async()=>({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_pool'}}));
  const {harness,db} = setup(send as any);
  seed(db,'ans_first');
  seed(db,'ans_second');
  const call = (name:string, input:object) => harness.behavior.callRpc(name,input);
  for (const id of ['ans_first','ans_second']) await call('poolAdd',{threadId:'t',itemId:id,quote:'Question',note:'Yes'});
  await call('poolSend',{threadId:'t'});
  const rows = db.prepare('SELECT owner_answer_queue_id,answered_at,updated_at FROM items').all() as {owner_answer_queue_id:string;answered_at:number;updated_at:number}[];
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual(rows[1]);
  expect(rows[0]).toMatchObject({owner_answer_queue_id:'qmsg_pool',answered_at:expect.any(Number),updated_at:rows[0].answered_at});
  harness.sdk.stub('threads.queuedMessages.list',async()=>[{id:'qmsg_pool',threadId:'t',originPluginId:'agent-hub',updatedAt:Date.now(),state:'waiting',waitingOn:{kind:'thread-busy'}}] as any);
  const output = String(await harness.behavior.callAgentTool('agent_hub_list',{}, {threadId:'t'}));
  expect(output).toContain('delivery pending');
  expect(output).toContain('ans_first');
  expect(output).toContain('ans_second');
 });
describe('owner answer waiting in the queue',()=>{
 const queuedSend=(id:string)=>vi.fn(async()=>({ok:true,delivery:'queued' as const,queuedMessage:{id}}));
 const entryOf=(id:string,text='Yes')=>({id,threadId:'t',createdAt:5,content:[{type:'text',text,mentions:[]}],payload:{kind:'inline'}}) as any;
 const state=(db:Database.Database,id='ans_q')=>db.prepare('SELECT status,answer,answer_source,answered_at,updated_at,owner_answer_queue_id AS link,deadline_at,reminders,reminded_at,declined_at FROM items WHERE id=?').get(id) as any;
 const invalidations=(harness:any)=>harness.inspection.experimental_rpcInvalidations.filter((tags:string[])=>tags?.includes(ITEMS_TAG)).length;
 const answered=async(id='qmsg_a')=>{const r=setup(queuedSend(id) as any); seed(r.db,'ans_q'); await r.harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'}); return r;};
 it('records a queued answer with its queue row and shows the link to clients',async()=>{
  const {harness,db}=await answered();
  expect(state(db)).toMatchObject({status:'replied',answer:'Yes',answer_source:'user',link:'qmsg_a'});
  const data=await harness.behavior.callRpc('list',{view:'all',threadId:'t'}) as any;
  expect(data.items[0]).toMatchObject({id:'ans_q',status:'replied',ownerAnswerQueueId:'qmsg_a'});
 });
 it('leaves questions awaiting delivery out of a history search before the limit, not out of other views',async()=>{
  const {harness,db}=setup();
  for(let n=0;n<25;n++){seed(db,`ans_w${n}`,'for_me'); db.prepare("UPDATE items SET status='replied',answer='ship it',answer_source='user',owner_answer_queue_id=?,question='ship it',created_at=?,answered_at=? WHERE id=?").run(`qmsg_${n}`,100+n,100+n,`ans_w${n}`);}
  seed(db,'ans_old','for_me'); db.prepare("UPDATE items SET status='replied',answer='ship it',answer_source='user',question='ship it' WHERE id='ans_old'").run();
  const found=await harness.behavior.callRpc('list',{view:'all',threadId:'t',query:'ship',limit:20}) as any;
  expect(found.items.map((item:any)=>item.id)).toEqual(['ans_old']);
  expect((await harness.behavior.callRpc('list',{view:'all',threadId:'t',limit:50}) as any).items).toHaveLength(26);
  db.prepare("UPDATE items SET pinned=1 WHERE id='ans_w0'").run();
  expect((await harness.behavior.callRpc('list',{view:'pinned',threadId:'t',query:'ship'}) as any).items.map((item:any)=>item.id)).toEqual(['ans_w0']);
 });
 it('reopens the question when its queue row is deleted, and agents see it open again',async()=>{
  const {harness,db,send}=setup(queuedSend('qmsg_a') as any); seed(db,'ans_q');
  const past=Date.now()-1000; db.prepare('UPDATE items SET deadline_at=?,reminders=2,declined_at=5 WHERE id=?').run(past,'ans_q');
  await harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  const before=invalidations(harness);
  const time=Date.now();
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_a',threadId:'t'}} as any);
  expect(state(db)).toMatchObject({status:'open',answer:null,answer_source:null,answered_at:null,link:null,deadline_at:null,reminders:0,declined_at:null});
  expect(state(db).reminded_at).toBeGreaterThanOrEqual(time); expect(state(db).updated_at).toBeGreaterThanOrEqual(time);
  await vi.waitFor(()=>expect(invalidations(harness)).toBeGreaterThan(before));
  expect(send).toHaveBeenCalledTimes(1); // the overdue deadline is gone, so nothing answers it by default
  const listed=String(await harness.behavior.callAgentTool('agent_hub_list',{},{threadId:'t'}));
  expect(listed).toContain('Your open questions to the user:\nans_q'); expect(listed).not.toContain('delivery pending');
 });
 it('keeps a deadline that has not passed when the question reopens',async()=>{
  const {harness,db}=setup(queuedSend('qmsg_a') as any); seed(db,'ans_q'); const later=Date.now()+3_600_000; db.prepare('UPDATE items SET deadline_at=? WHERE id=?').run(later,'ans_q');
  await harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_a',threadId:'t'}} as any);
  expect(state(db)).toMatchObject({status:'open',deadline_at:later});
 });
 it('keeps a withdrawn question withdrawn when its answer row is deleted',async()=>{
  const {harness,db}=setup(queuedSend('qmsg_a') as any); seed(db,'ans_q'); db.prepare("UPDATE items SET dismissed_at=5,answer_source='agent' WHERE id='ans_q'").run();
  await harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_a',threadId:'t'}} as any);
  expect(state(db)).toMatchObject({status:'open',answer_source:'agent',link:null});
  expect(db.prepare('SELECT dismissed_at FROM items WHERE id=?').get('ans_q')).toEqual({dismissed_at:5});
 });
 it('moves the question into the history at delivery: link released, answer and update time at that moment',async()=>{
  const {harness,db}=await answered();
  const before=invalidations(harness), time=vi.spyOn(Date,'now').mockReturnValue(2_000_000_000_000);
  try {await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_a','Yes edited')} as any);} finally {time.mockRestore();}
  expect(state(db)).toMatchObject({status:'replied',answer:'Yes',link:null,answered_at:2_000_000_000_000,updated_at:2_000_000_000_000});
  await vi.waitFor(()=>expect(invalidations(harness)).toBeGreaterThan(before));
  // The edited row text reaches the history as the delivered message; the question keeps the text it was answered with.
  expect(state(db).answer).toBe('Yes');
  const stamp=await harness.behavior.callRpc('queueStamp',{threadId:'t'}) as any;
  expect(stamp.outcomes).toEqual([expect.objectContaining({id:'qmsg_a',kind:'dispatched',owner:expect.objectContaining({text:expect.stringContaining('Yes edited')})})]);
  expect(stamp.outcomes[0].owner.text).not.toBe('Yes');
 });
 it('applies an outcome that arrived before the answer was recorded',async()=>{
  let ref:any; const early=(kind:'cancelled'|'dispatched')=>vi.fn(async()=>{await ref.behavior.emitThreadEvent(`message.${kind}` as any,{entry:entryOf('qmsg_early')} as any); return {ok:true,delivery:'queued' as const,queuedMessage:{id:'qmsg_early'}};});
  const gone=setup(early('cancelled') as any); ref=gone.harness; seed(gone.db,'ans_q');
  await gone.harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  expect(state(gone.db)).toMatchObject({status:'open',answer:null,link:null}); expect(state(gone.db).updated_at).toBeGreaterThan(1);
  const sent=setup(early('dispatched') as any); ref=sent.harness; seed(sent.db,'ans_q');
  await sent.harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  expect(state(sent.db)).toMatchObject({status:'replied',answer:'Yes',link:null}); expect(state(sent.db).answered_at).toBeGreaterThan(1);
 });
 it('keeps an early deletion for the send in flight after the short outcome list dropped it',async()=>{
  const gate=deferred<{ok:true;delivery:'queued';queuedMessage:{id:string}}>();
  const {harness,db,send}=setup(vi.fn(()=>gate.promise) as any); seed(db,'ans_q');
  const reply=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  await vi.waitFor(()=>expect(send).toHaveBeenCalled());
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_early',threadId:'t'}} as any);
  for (let n=0;n<70;n++) await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf(`qmsg_other${n}`)} as any);
  expect(((await harness.behavior.callRpc('queueStamp',{threadId:'t'})) as any).outcomes.some((outcome:any)=>outcome.id==='qmsg_early')).toBe(false);
  gate.resolve({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_early'}}); await reply;
  expect(state(db)).toMatchObject({status:'open',answer:null,link:null});
 });
 it('keeps an early delivery for the send in flight after the short outcome list dropped it',async()=>{
  const gate=deferred<{ok:true;delivery:'queued';queuedMessage:{id:string}}>();
  const {harness,db,send}=setup(vi.fn(()=>gate.promise) as any); seed(db,'ans_q');
  const reply=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  await vi.waitFor(()=>expect(send).toHaveBeenCalled());
  await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_early')} as any);
  for (let n=0;n<70;n++) await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:`qmsg_other${n}`,threadId:'t'}} as any);
  gate.resolve({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_early'}}); await reply;
  expect(state(db)).toMatchObject({status:'replied',answer:'Yes',link:null});
 });
 it.each([['deletion','message.cancelled',{ok:true,delivery:'queued'} as const,{status:'open',answer:null,link:null}],['delivery','message.dispatched',{ok:true,delivery:'queued'} as const,{status:'replied',answer:'Yes',link:null}]] as const)('keeps an early %s for the send in flight through any number of unrelated events',async(_,name,_r,expected)=>{
  const gate=deferred<{ok:true;delivery:'queued';queuedMessage:{id:string}}>();
  const {harness,db,send}=setup(vi.fn(()=>gate.promise) as any); seed(db,'ans_q');
  const other=(n:number)=>harness.behavior.emitThreadEvent((name==='message.cancelled' ? 'message.dispatched' : 'message.cancelled') as any,{entry:name==='message.cancelled' ? entryOf(`qmsg_other${n}`) : {id:`qmsg_other${n}`,threadId:'t'}} as any);
  const reply=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  await vi.waitFor(()=>expect(send).toHaveBeenCalled());
  for (let n=0;n<300;n++) await other(n); // more than the in-flight list ever held
  await harness.behavior.emitThreadEvent(name,{entry:name==='message.cancelled' ? {id:'qmsg_early',threadId:'t'} : entryOf('qmsg_early')} as any);
  for (let n=300;n<400;n++) await other(n); // and more than the chat's short list holds after it
  expect(((await harness.behavior.callRpc('queueStamp',{threadId:'t'})) as any).outcomes.some((outcome:any)=>outcome.id==='qmsg_early')).toBe(false);
  gate.resolve({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_early'}}); await reply;
  expect(state(db)).toMatchObject(expected);
 });
 it('forgets an early outcome once the send has ended',async()=>{
  let fail!:(error:Error)=>void; const stuck=new Promise<never>((_,reject)=>{fail=reject;});
  const {harness,db,send}=setup(vi.fn(()=>stuck) as any); seed(db,'ans_q');
  const failing=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'}); failing.catch(()=>{}); await vi.waitFor(()=>expect(send).toHaveBeenCalled()); await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_x',threadId:'t'}} as any);
  fail(new Error('network')); await expect(failing).rejects.toThrow();
  harness.sdk.stub('threads.send',(async()=>({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_x'}})) as any);
  for (let n=0;n<70;n++) await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf(`qmsg_other${n}`)} as any);
  await harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  expect(state(db)).toMatchObject({status:'replied',link:'qmsg_x'});
 });
 it('refreshes queueRowLinks when a send fails without any queue event',async()=>{
  let fail!:(error:Error)=>void; const stuck=new Promise<never>((_,reject)=>{fail=reject;});
  const {harness,db,send}=setup(vi.fn(()=>stuck) as any); seed(db,'ans_q');
  const links=()=>harness.behavior.callRpc('queueRowLinks',{threadId:'t',ids:['qmsg_a']}) as Promise<any>;
  const queueInvalidations=()=>harness.inspection.experimental_rpcInvalidations.filter(tags=>tags?.includes(QUEUE_TAG)).length;
  const reply=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'}); reply.catch(()=>{}); await vi.waitFor(()=>expect(send).toHaveBeenCalled());
  expect((await links()).replying).toBe(true); const before=queueInvalidations();
  fail(new Error('network')); await expect(reply).rejects.toThrow();
  expect(queueInvalidations()).toBeGreaterThan(before);
  expect(await links()).toEqual({linked:[],replying:false,items:[]});
 });
 it('refreshes queueRowLinks when a send that links no question succeeds, though no event follows it',async()=>{
  const gate=deferred<{ok:true;delivery:'queued';queuedMessage:{id:string}}>();
  const {harness,db,send}=setup(vi.fn(()=>gate.promise) as any); seed(db,'ans_m','mine');
  const links=()=>harness.behavior.callRpc('queueRowLinks',{threadId:'t',ids:['qmsg_m']}) as Promise<any>;
  const queueInvalidations=()=>harness.inspection.experimental_rpcInvalidations.filter(tags=>tags?.includes(QUEUE_TAG)).length;
  const reply=harness.behavior.callRpc('reply',{id:'ans_m',text:'Follow-up'}); await vi.waitFor(()=>expect(send).toHaveBeenCalled());
  await harness.behavior.emitThreadEvent('message.queued',{entry:{id:'qmsg_m',threadId:'t'}} as any); // the row's own event comes before the send returns
  expect((await links()).replying).toBe(true); const before=queueInvalidations();
  gate.resolve({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_m'}}); await reply;
  expect(queueInvalidations()).toBeGreaterThan(before);
  expect(await links()).toEqual({linked:[],replying:false,items:[]});
 });
 it('leaves an immediate answer, a draft and a scheduled answer as before',async()=>{
  const {harness,db}=setup(vi.fn(async()=>({ok:true,delivery:'sent'})) as any); seed(db,'ans_q');
  await harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
  expect(state(db)).toMatchObject({status:'replied',link:null}); expect(state(db).answered_at).toBeGreaterThan(1);
 });
 it('applies delivery and deletion to every question of a pooled row',async()=>{
  const pooled=async()=>{const r=setup(queuedSend('qmsg_pool') as any); seed(r.db,'ans_first'); seed(r.db,'ans_second');
   for (const id of ['ans_first','ans_second']) await r.harness.behavior.callRpc('poolAdd',{threadId:'t',itemId:id,quote:'Question',note:'Yes'});
   expect(r.db.prepare('SELECT owner_answer_queue_id FROM items').all()).toEqual([{owner_answer_queue_id:null},{owner_answer_queue_id:null}]);
   await r.harness.behavior.callRpc('poolSend',{threadId:'t'}); return r;};
  const cancelled=await pooled();
  await cancelled.harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_pool',threadId:'t'}} as any);
  expect(cancelled.db.prepare('SELECT status,owner_answer_queue_id AS link FROM items').all()).toEqual([{status:'open',link:null},{status:'open',link:null}]);
  const delivered=await pooled();
  await delivered.harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_pool')} as any);
  const rows=delivered.db.prepare('SELECT status,answered_at,updated_at,owner_answer_queue_id AS link FROM items').all() as any[];
  expect(rows[0]).toEqual(rows[1]); expect(rows[0]).toMatchObject({status:'replied',link:null,answered_at:rows[0].updated_at});
 });
 describe('an outcome nobody reported',()=>{
  const sweeping=async()=>{
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
   const r=await answered(); let rows:any[]=[]; r.harness.sdk.stub('threads.queuedMessages.list',(async()=>rows) as any);
   return {...r,show:(row:boolean)=>{rows=row ? [{id:'qmsg_a',threadId:'t'}] : [];},minutes:(n:number)=>vi.advanceTimersByTimeAsync(n*60_000)};
  };
  it('keeps the link while the row is missing for under ten minutes, then applies a delivery that arrives',async()=>{
   const {harness,db,show,minutes}=await sweeping(); show(false); await minutes(9);
   expect(state(db)).toMatchObject({status:'replied',link:'qmsg_a'});
   await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_a')} as any);
   expect(state(db)).toMatchObject({status:'replied',link:null});
  });
  it('keeps the link while the row is missing for under ten minutes, then applies a deletion that arrives',async()=>{
   const {harness,db,show,minutes}=await sweeping(); show(false); await minutes(9);
   await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_a',threadId:'t'}} as any);
   expect(state(db)).toMatchObject({status:'open',link:null});
  });
  it('drops the link after ten minutes without any event, keeps the question answered, and refreshes open pages',async()=>{
   const {harness,db,show,minutes}=await sweeping(); show(false); const before=invalidations(harness);
   await minutes(11);
   expect(state(db)).toMatchObject({status:'replied',answer:'Yes',link:null}); expect(invalidations(harness)).toBeGreaterThan(before);
   await harness.behavior.emitThreadEvent('message.cancelled',{entry:{id:'qmsg_a',threadId:'t'}} as any);
   expect(state(db).status).toBe('replied'); // never reopens once the outcome is unknown
  });
  it('restarts the ten minutes whenever the row shows up in the queue again',async()=>{
   const {db,show,minutes}=await sweeping(); show(false); await minutes(9); show(true); await minutes(1); show(false);
   await minutes(9); expect(state(db).link).toBe('qmsg_a'); // without the restart the link would be gone ten minutes after the first miss
   await minutes(2); expect(state(db).link).toBeNull();
  });
  it('learns nothing from a queue read that fails',async()=>{
   const {harness,db,minutes}=await sweeping(); harness.sdk.stub('threads.queuedMessages.list',(async()=>{throw new Error('offline');}) as any);
   await minutes(30); expect(state(db)).toMatchObject({status:'replied',link:'qmsg_a'});
  });
  it('restarts the ten minutes after a stretch of failed queue reads',async()=>{
   const {harness,db,show,minutes}=await sweeping(); const list=vi.fn(async()=>[] as any[]); harness.sdk.stub('threads.queuedMessages.list',list as any);
   await minutes(2); // the first miss
   harness.sdk.stub('threads.queuedMessages.list',(async()=>{throw new Error('offline');}) as any); await minutes(12);
   harness.sdk.stub('threads.queuedMessages.list',(async()=>[]) as any); show(false); await minutes(2); // a second, separate miss
   expect(state(db).link).toBe('qmsg_a'); await minutes(8); expect(state(db).link).toBe('qmsg_a');
   await minutes(3); expect(state(db).link).toBeNull();
  });
  it('treats a stalled queue read as a failed one and still reaches the other threads',async()=>{
   const {harness,db,minutes}=await sweeping(); seed(db,'ans_u','for_me','u');
   db.prepare("UPDATE items SET status='replied',answer='Yes',answer_source='user',owner_answer_queue_id='qmsg_u' WHERE id='ans_u'").run();
   harness.sdk.stub('threads.queuedMessages.list',(async({threadId}:{threadId:string})=>threadId==='t' ? new Promise(()=>{}) : []) as any);
   await minutes(12);
   expect(db.prepare("SELECT owner_answer_queue_id AS link FROM items WHERE id='ans_u'").get()).toEqual({link:null});
   expect(state(db).link).toBe('qmsg_a'); // the stalled thread's row stays linked
  });
  it('stops a sweep whose read is still out when the plugin is disposed',async()=>{
   const {harness,db,show,minutes}=await sweeping(); show(false); await minutes(10); // the row has been missing for nine minutes
   let signal: AbortSignal|undefined; const gate=deferred<any[]>(); const list=vi.fn(async(args:any)=>{signal=args.signal; return gate.promise;});
   harness.sdk.stub('threads.queuedMessages.list',list as any);
   await vi.advanceTimersByTimeAsync(60_000); expect(list).toHaveBeenCalledTimes(1); // the sweep that would reach ten minutes
   const writes=vi.spyOn(db,'prepare'); // the database closes with the plugin, so a sweep that went on would fail on it or start new reads
   await harness.lifecycle.dispose(); expect(signal?.aborted).toBe(true); writes.mockClear();
   gate.resolve([]); await minutes(30);
   expect(writes).not.toHaveBeenCalled(); expect(list).toHaveBeenCalledTimes(1);
  });
  it('runs one sweep at a time, though a link is recorded while a slow one is still reading',async()=>{
   const {harness,db,send,show,minutes}=await sweeping(); show(true); send.mockImplementation(async()=>({ok:true,delivery:'queued' as const,queuedMessage:{id:'qmsg_new'}}));
   for (let n=0;n<13;n++) {seed(db,`ans_s${n}`,'for_me',`s${n}`); db.prepare("UPDATE items SET status='replied',answer='Yes',answer_source='user',owner_answer_queue_id=? WHERE id=?").run(`qmsg_s${n}`,`ans_s${n}`);}
   let active=0, most=0; const threads:string[]=[];
   harness.sdk.stub('threads.queuedMessages.list',(async({threadId,signal}:{threadId:string;signal:AbortSignal})=>{active++; most=Math.max(most,active); threads.push(threadId); signal.addEventListener('abort',()=>{active--;},{once:true}); return new Promise(()=>{});}) as any);
   await vi.advanceTimersByTimeAsync(62_000); // 14 stalled reads of five seconds each: this sweep outlasts the one-minute interval
   seed(db,'ans_new','for_me','z'); await harness.behavior.callRpc('reply',{id:'ans_new',text:'Yes'});
   await minutes(5);
   expect(most).toBe(1); expect(threads).toContain('z'); expect(state(db,'ans_new').link).toBe('qmsg_new');
  });
  it('stops sweeping once no question is linked',async()=>{
   const {harness,show,minutes}=await sweeping(); show(true); const list=vi.fn(async()=>[{id:'qmsg_a',threadId:'t'}]); harness.sdk.stub('threads.queuedMessages.list',list as any);
   await minutes(2); const calls=list.mock.calls.length; expect(calls).toBeGreaterThan(0);
   await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_a')} as any); await minutes(10);
   expect(list).toHaveBeenCalledTimes(calls);
  });
 });
 describe('queueRowLinks',()=>{
  it('reports linked rows from the database, whatever pages a client has loaded',async()=>{
   const {harness}=await answered();
   const links=(threadId:string,ids:string[])=>harness.behavior.callRpc('queueRowLinks',{threadId,ids}) as Promise<any>;
   expect(await links('t',['qmsg_a','qmsg_b'])).toEqual({linked:['qmsg_a'],replying:false,items:[]});
   expect(await links('t',['qmsg_b'])).toEqual({linked:[],replying:false,items:[]});
   expect(await links('other',['qmsg_a'])).toEqual({linked:[],replying:false,items:[]});
   expect(await links('t',[])).toEqual({linked:[],replying:false,items:[]});
   await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_a')} as any);
   expect(await links('t',['qmsg_a'])).toEqual({linked:[],replying:false,items:[]});
  });
  it('reports the real state of the questions a client asks about: linked, delivered, or open again',async()=>{
   const {harness}=await answered();
   const state=(itemIds:string[],threadId='t')=>harness.behavior.callRpc('queueRowLinks',{threadId,ids:['qmsg_a'],itemIds}).then((out:any)=>out.items) as Promise<any[]>;
   expect(await state(['ans_q'])).toEqual([{id:'ans_q',status:'replied',answeredAt:expect.any(Number),ownerAnswerQueueId:'qmsg_a'}]);
   expect(await state(['ans_q'],'other')).toEqual([]);
   await harness.behavior.emitThreadEvent('message.dispatched',{entry:entryOf('qmsg_a')} as any);
   expect(await state(['ans_q'])).toEqual([{id:'ans_q',status:'replied',answeredAt:expect.any(Number),ownerAnswerQueueId:null}]);
  });
  it('reports a question open again once its queued answer is cancelled',async()=>{
   const {harness}=await answered();
   await harness.behavior.emitThreadEvent('message.cancelled',{entry:entryOf('qmsg_a')} as any);
   expect(await harness.behavior.callRpc('queueRowLinks',{threadId:'t',ids:['qmsg_a'],itemIds:['ans_q']})).toEqual({linked:[],replying:false,items:[{id:'ans_q',status:'open',answeredAt:null,ownerAnswerQueueId:null}]});
  });
  it('says an answer is being sent while its queue row is already visible but not yet linked',async()=>{
   const gate=deferred<{ok:true;delivery:'queued';queuedMessage:{id:string}}>();
   const {harness,db}=setup(vi.fn(()=>gate.promise) as any); seed(db,'ans_q');
   const links=()=>harness.behavior.callRpc('queueRowLinks',{threadId:'t',ids:['qmsg_a']}) as Promise<any>;
   const reply=harness.behavior.callRpc('reply',{id:'ans_q',text:'Yes'});
   expect(await links()).toEqual({linked:[],replying:true,items:[]});
   gate.resolve({ok:true,delivery:'queued',queuedMessage:{id:'qmsg_a'}}); await reply;
   expect(await links()).toEqual({linked:['qmsg_a'],replying:false,items:[]});
  });
 });
});
 it('leaves a failed send open, releases its guard and never retries automatically',async()=>{
  const send=vi.fn(async()=>{throw new Error('network');}); const {harness,db}=setup(send); seed(db);
  await expect(harness.behavior.callRpc('reply',{id:'ans_one',text:'reply'})).rejects.toThrow('Delivery uncertain');
  expect(db.prepare('SELECT status,answer FROM items').get()).toEqual({status:'open',answer:null}); expect(send).toHaveBeenCalledTimes(1);
  await expect(harness.behavior.callRpc('reply',{id:'ans_one',text:'retry'})).rejects.toThrow('Delivery uncertain'); expect(send).toHaveBeenCalledTimes(2);
 });
 it('mine reply is a follow-up and never changes status',async()=>{
  const {harness,db}=setup(); seed(db,'ans_one','mine');
  await harness.behavior.callRpc('reply',{id:'ans_one',text:'follow up'});
  expect(db.prepare('SELECT status FROM items').get()).toEqual({status:'waiting'});
 });
 it('deduplicates saved text and deletion preserves saved items',async()=>{
  const {harness,db}=setup(); seed(db,'ans_mine','mine'); seed(db,'ans_open');
  const input={threadId:'t',seq:50,role:'assistant',text:'saved text'};
  const saved=await harness.behavior.callRpc('save',input);
  expect(await harness.behavior.callRpc('save',input)).toEqual({...saved as object,created:false});
  await harness.behavior.callAgentTool('agent_hub_list',{}, {threadId:'t'});
  const result=await harness.behavior.emitThreadEvent('thread.deleted',{thread:makeThreadResponse({id:'t'})}); expect(result.errors).toEqual([]);
  expect(db.prepare('SELECT kind,thread_deleted FROM items').all()).toEqual([{kind:'saved',thread_deleted:1}]);
  expect(db.prepare('SELECT * FROM threads_state').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM request_aliases').all()).toEqual([]);
 });
 it('invalidates after committed RPC/tool/ingestion/deletion writes',async()=>{
  const {harness,db}=setup(); seed(db);
  const seen:string[]=[];
  const off=harness.inspection.experimental_onRpcInvalidation(()=>{seen.push((db.prepare("SELECT status FROM items WHERE id='ans_one'").get() as any)?.status ?? 'deleted');});
  await harness.behavior.callRpc('reply',{id:'ans_one',text:'yes'}); expect(seen.at(-1)).toBe('replied');
  await harness.behavior.callAgentTool('agent_hub_ask',{question:'hello'},{threadId:'t'});
  await harness.behavior.emitThreadEvent('thread.deleted',{thread:makeThreadResponse({id:'t'})});
  await vi.waitFor(()=>expect(seen.at(-1)).toBe('deleted')); // the burst collapses into one trailing invalidate
  expect(harness.inspection.experimental_rpcInvalidations.every(tags=>JSON.stringify(tags)===JSON.stringify([ITEMS_TAG,COUNTS_TAG]) || JSON.stringify(tags)===JSON.stringify([RECIPIENTS_TAG]) || JSON.stringify(tags)===JSON.stringify([POOLS_TAG]) || JSON.stringify(tags)===JSON.stringify([QUEUE_TAG]))).toBe(true); off(); // QUEUE_TAG: the send guard's release
 });
 it('coalesces a burst of invalidations into a leading and one trailing call',async()=>{
  const {harness}=setup();
  for(const q of ['a','b','c']) await harness.behavior.callAgentTool('agent_hub_ask',{question:q},{threadId:'t'});
  const items=()=>harness.inspection.experimental_rpcInvalidations.filter(tags=>tags?.includes(ITEMS_TAG)).length;
  expect(items()).toBe(1); await vi.waitFor(()=>expect(items()).toBe(2));
 });
 it('sends recipients invalidations as their own call, a leading one and one trailing call RECIPIENTS_THROTTLE_MS later',async()=>{
  vi.useFakeTimers(); const {harness}=setup();
  const recipients=()=>harness.inspection.experimental_rpcInvalidations.filter(tags=>tags?.includes(RECIPIENTS_TAG)).length;
  for(const q of ['a','b','c']) await harness.behavior.callAgentTool('agent_hub_ask',{question:q},{threadId:'t'});
  await vi.advanceTimersByTimeAsync(RECIPIENTS_THROTTLE_MS-1); expect(recipients()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); expect(recipients()).toBe(2);
  expect(harness.inspection.experimental_rpcInvalidations.some(tags=>tags?.includes(RECIPIENTS_TAG) && tags.length>1)).toBe(false);
 });
 it('moves a contact under its new parent and back as bb changes the parent',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','thr_example');
  harness.sdk.stub('threads.events.list',async()=>[]);
  const ids=async()=>((await harness.behavior.callRpc('recipients',{})) as any).recipients.map((r:any)=>r.threadId);
  expect(await ids()).toEqual(['thr_example']);
  await harness.behavior.emitThreadEvent('experimental_thread.parentChanged',{thread:makeThreadResponse({id:'thr_example',parentThreadId:'thr_example_parent'}),previousParentThreadId:null} as any);
  await vi.waitFor(async()=>expect(await ids()).toEqual([]));
  await harness.behavior.emitThreadEvent('experimental_thread.parentChanged',{thread:makeThreadResponse({id:'thr_example',parentThreadId:null}),previousParentThreadId:'thr_example_parent'} as any);
  await vi.waitFor(async()=>expect(await ids()).toEqual(['thr_example']));
 });
 it('lists a new top-level thread as a contact before its first events arrive',async()=>{
  const {harness,db}=setup(), thread=makeThreadResponse({id:'thr_example',parentThreadId:null});
  harness.sdk.stub('threads.get',async()=>thread); harness.sdk.stub('threads.events.list',async()=>[]);
  await harness.behavior.emitThreadEvent('thread.created',{thread} as any);
  await vi.waitFor(()=>expect(db.prepare("SELECT 1 FROM threads_state WHERE thread_id='thr_example'").get()).toBeTruthy());
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients.map((r:any)=>r.threadId)).toEqual(['thr_example']);
  await harness.behavior.emitThreadEvent('thread.created',{thread:makeThreadResponse({id:'thr_example_child',parentThreadId:'thr_example'})} as any);
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients.map((r:any)=>r.threadId)).toEqual(['thr_example']);
 });
 it.each(['live','list','recipients','legacy-list','legacy-recipients'])('ingests sub-thread history read, background outside aggregates and a later owner reply unread via %s',async mode=>{
  const {harness,db}=setup(), sub='thr_example_child', thread=makeThreadResponse({id:sub,parentThreadId:'thr_example'});
  const push=vi.fn(async()=>({channels:['mobile']}));
  harness.sdk.stub('threads.get',async()=>thread); harness.sdk.stub('plugins.callRpc',push as any);
  const events:any[]=[{seq:1,type:'client/turn/requested',data:{initiator:'user',requestId:'req_example',input:[{type:'text',text:'Inspect the result?'}]}},{seq:2,type:'turn/started',scope:{turnId:'turn_example'},data:{}},{seq:3,type:'turn/input/accepted',scope:{turnId:'turn_example'},data:{clientRequestId:'req_example'}},{seq:4,type:'item/completed',scope:{turnId:'turn_example'},data:{item:{type:'agentMessage',text:'Ready. Shall I continue?'}}},{seq:5,type:'turn/completed',scope:{turnId:'turn_example'},data:{status:'completed'}}];
  for(const e of events) e.createdAt=1; // from before Agent Hub started
  harness.sdk.stub('threads.events.list',async(a:any)=>events.filter(e=>e.seq>Number(a.afterSeq ?? 0)) as any);
  if(mode.startsWith('legacy')) db.prepare('INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES (?,0,0)').run(sub);
  if(mode==='live') {
   await harness.behavior.emitThreadEvent('experimental_thread.events',{thread,sequence:5} as any);
   await vi.waitFor(()=>expect(db.prepare('SELECT last_seq FROM threads_state WHERE thread_id=?').get(sub)).toEqual({last_seq:5}));
  } else if(mode.endsWith('recipients')) expect((await harness.behavior.callRpc('recipients',{selected:sub}) as any).recipients).toEqual([]);
  const history=await harness.behavior.callRpc('list',{view:'all',threadId:sub}) as any;
  expect(history.items).toMatchObject([{question:'Inspect the result?',answer:'Ready. Shall I continue?'}]);
  expect(history.items.every((i:any)=>i.readAt!==null)).toBe(true);
  if(mode==='live') {
   events.push(...events.slice(0,5).map(e=>({...e,seq:e.seq+5,createdAt:Date.now(),scope:e.scope ? {turnId:'turn_example_next'} : undefined,data:{...e.data,...(e.type==='client/turn/requested' ? {requestId:'req_example_next'} : e.type==='turn/input/accepted' ? {clientRequestId:'req_example_next'} : {})}})));
   await harness.behavior.emitThreadEvent('experimental_thread.events',{thread,sequence:10} as any);
   await vi.waitFor(()=>expect(db.prepare('SELECT last_seq FROM threads_state WHERE thread_id=?').get(sub)).toEqual({last_seq:10}));
   expect(db.prepare('SELECT kind,question_seq FROM items WHERE read_at IS NULL').all()).toEqual([{kind:'mine',question_seq:6}]);
  }
  const fresh=mode==='live' ? 1 : 0;
  db.prepare("UPDATE items SET read_at=NULL,notify_state=1,asks=1 WHERE kind<>'mine'").run();
  expect(db.prepare("SELECT 1 FROM items WHERE kind<>'mine' AND (read_at IS NULL OR notify_state<>0 OR asks<>0)").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM items WHERE kind='for_me'").get()).toBeUndefined();
  expect(await harness.behavior.callRpc('counts',{})).toEqual({unread:fresh,waiting:0,forMe:0,inbox:fresh});
  expect(await harness.behavior.callRpc('recipients',{selected:sub})).toMatchObject({recipients:[],subUnread:fresh ? {[sub]:1} : {}});
  db.prepare('UPDATE items SET pinned=1').run();
  for(const view of ['all','unread','waiting','for_me','saved','pinned']) expect((await harness.behavior.callRpc('list',{view,query:'result'}) as any).items.every((i:any)=>i.kind==='mine')).toBe(true);
  const digest=JSON.parse((await harness.behavior.runCli(['digest','--json'])).stdout);
  expect(digest.newAnswers.total).toBe(fresh); expect(digest.waiting.total).toBe(0);
  expect(push).not.toHaveBeenCalled(); // the default level pushes questions only; notify.test covers the reply at 'all'
 });
 it('replays a sub-session first seen after a failed first drain with only its replies since the start unread',async()=>{
  const {harness,db}=setup(), sub='thr_example_child', thread=makeThreadResponse({id:sub,parentThreadId:'thr_example'});
  harness.sdk.stub('threads.get',async()=>thread);
  const turn=(seq:number,at:number,text:string)=>[{seq,createdAt:at,type:'client/turn/requested',data:{initiator:'user',requestId:`req_${seq}`,input:[{type:'text',text}]}},{seq:seq+1,createdAt:at,type:'turn/started',scope:{turnId:`turn_${seq}`},data:{}},{seq:seq+2,createdAt:at,type:'turn/input/accepted',scope:{turnId:`turn_${seq}`},data:{clientRequestId:`req_${seq}`}},{seq:seq+3,createdAt:at,type:'item/completed',scope:{turnId:`turn_${seq}`},data:{item:{type:'agentMessage',text:'It is done, see the summary.'}}},{seq:seq+4,createdAt:at,type:'turn/completed',scope:{turnId:`turn_${seq}`},data:{status:'completed'}}];
  const events:any[]=[...turn(1,1,'Is the old check green?'),...turn(6,Date.now()+1000,'Is the new check green?')];
  let fail=true;
  harness.sdk.stub('threads.events.list',async(a:any)=>{if(fail){fail=false;throw new Error('temporarily unavailable');} return events.filter(e=>e.seq>Number(a.afterSeq ?? 0)) as any;});
  await harness.behavior.callRpc('recipients',{selected:sub}).catch(()=>{});
  await vi.waitFor(async()=>{await harness.behavior.callRpc('recipients',{selected:sub}); expect(db.prepare('SELECT last_seq FROM threads_state WHERE thread_id=?').get(sub)).toEqual({last_seq:10});});
  expect(db.prepare("SELECT question,read_at IS NULL AS unread FROM items WHERE kind='mine' ORDER BY question_seq").all()).toEqual([{question:'Is the old check green?',unread:0},{question:'Is the new check green?',unread:1}]);
 });
 it('keeps explicit sub-agent asks visible and sub-thread reports read',async()=>{
  const {harness,db}=setup(),sub='thr_example_child';
  harness.sdk.stub('threads.get',async()=>makeThreadResponse({id:sub,parentThreadId:'thr_example'}));
  const push=vi.fn(async()=>({channels:['mobile']})); harness.sdk.stub('plugins.callRpc',push as any);
  const id=await harness.behavior.callAgentTool('agent_hub_ask',{question:'Choose an option',urgency:'blocking'},{threadId:sub});
  expect((await harness.behavior.callRpc('list',{view:'for_me'}) as any).items.map((i:any)=>i.id)).toEqual([id]);
  expect((await harness.behavior.callRpc('counts',{}) as any).forMe).toBe(1);
  await vi.waitFor(()=>expect(push).toHaveBeenCalledWith(expect.objectContaining({pluginId:'push-notifications',input:expect.objectContaining({threadId:sub})})));
  expect((await harness.behavior.callRpc('recipients',{selected:sub}) as any).recipients).toEqual([]);
  db.prepare("UPDATE threads_state SET active_turn_id='turn_example' WHERE thread_id=?").run(sub);
  expect(await harness.behavior.callAgentTool('agent_hub_report',{},{threadId:sub})).toContain('sub-thread');
 });
 it('keeps saved sub-thread history out of aggregates after deletion',async()=>{
  const {harness,db}=setup(),sub='thr_example_child',thread=makeThreadResponse({id:sub,parentThreadId:'thr_example'});
  harness.sdk.stub('threads.get',async()=>thread);
  await harness.behavior.callAgentTool('agent_hub_ask',{question:'Choose an option'},{threadId:sub});
  seed(db,'ans_example_saved','saved',sub);
  await harness.behavior.emitThreadEvent('thread.deleted',{thread});
  await vi.waitFor(()=>expect(db.prepare("SELECT thread_deleted FROM items WHERE id='ans_example_saved'").get()).toEqual({thread_deleted:1}));
  expect((await harness.behavior.callRpc('list',{view:'saved'}) as any).items).toEqual([]);
 });
 it('passes the hook payload thread to the driver (no threads.get)',async()=>{
  const {harness}=setup();
  await harness.behavior.emitThreadEvent('experimental_thread.events',{thread:makeThreadResponse({id:'top'}),sequence:5} as any);
  await vi.waitFor(()=>expect(harness.inspection.sdk.callsTo('threads.events.list').length).toBeGreaterThan(0));
  expect(harness.inspection.sdk.callsTo('threads.get')).toHaveLength(0);
 });
 it('does not invalidate when an empty thread is archived, unarchived or deleted',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','for_me','a');
  const count=()=>harness.inspection.experimental_rpcInvalidations.filter(tags=>tags?.includes(ITEMS_TAG)).length;
  for(const ev of ['thread.archived','thread.unarchived','thread.deleted']) await harness.behavior.emitThreadEvent(ev as any,{thread:makeThreadResponse({id:'empty'})});
  expect(count()).toBe(0);
  await harness.behavior.emitThreadEvent('thread.archived',{thread:makeThreadResponse({id:'a'})}); expect(count()).toBe(1);
 });
 it('publishes the final owner text for dispatch and only the ID for cancellation',async()=>{
  const {harness}=setup();
  const stamp=(threadId:string)=>harness.behavior.callRpc('queueStamp',{threadId});
  const entry={id:'q1',threadId:'thr_q',createdAt:1,content:[{type:'text',text:'Edited text',mentions:[]}],payload:{kind:'inline'}};
  expect(await stamp('thr_q')).toEqual({stamp:0,outcomes:[]});
  await harness.behavior.emitThreadEvent('message.queued',{entry} as any);
  expect(await stamp('thr_q')).toEqual({stamp:1,outcomes:[]});
  await harness.behavior.emitThreadEvent('message.dispatched',{entry} as any);
  await harness.behavior.emitThreadEvent('message.cancelled',{entry:{...entry,id:'q2'}} as any);
  expect(await stamp('thr_q')).toEqual({stamp:3,outcomes:[
    {id:'q1',kind:'dispatched',at:expect.any(Number),owner:{createdAt:1,text:'Edited text'}},
    {id:'q2',kind:'cancelled',at:expect.any(Number)},
  ]});
  expect(await stamp('thr_other')).toEqual({stamp:0,outcomes:[]});
  expect(harness.inspection.experimental_rpcInvalidations.length).toBe(3);
 });
 it('provides list/read/status CLI commands',async()=>{
  const {harness,db}=setup(); seed(db,'ans_one','mine'); db.prepare("UPDATE items SET status='answered'").run();
  const list=await harness.behavior.runCli(['list','--json']); expect(list.exitCode).toBe(0); expect(JSON.parse(list.stdout).items).toHaveLength(1);
  expect((await harness.behavior.runCli(['read','ans_one'])).exitCode).toBe(0);
  expect((await harness.behavior.runCli(['read','--all','--thread','t'])).exitCode).toBe(0);
  const status=JSON.parse((await harness.behavior.runCli(['status'])).stdout); expect(status.threads).toEqual({active:expect.any(Number),archived:0}); expect(status.errors).toEqual({total:0,latest:[]});
  expect(JSON.parse((await harness.behavior.runCli(['status','--thread','t'])).stdout)).toMatchObject({threadId:'t',archived:false,items:1});
 });
 it('pages the CLI list and shows one item in full',async()=>{
  const {harness,db}=setup(); for (const id of ['ans_a','ans_b','ans_c']) seed(db,id,'mine'); db.prepare("UPDATE items SET status='answered', answer='full answer'").run();
  const first=await harness.behavior.runCli(['list','--limit','2']); const lines=first.stdout.split('\n');
  expect(lines).toHaveLength(3); const cursor=lines[2].replace('More: --cursor ','');
  const rest=await harness.behavior.runCli(['list','--limit','2','--cursor',cursor]); expect(rest.stdout.split('\n')).toHaveLength(1);
  const one=await harness.behavior.runCli(['get','ans_b']); expect(one.stdout).toContain('--- answer\nfull answer');
  expect(JSON.parse((await harness.behavior.runCli(['get','ans_b','--json'])).stdout)).toMatchObject({id:'ans_b',answer:'full answer'});
  expect((await harness.behavior.runCli(['get','ans_missing'])).exitCode).not.toBe(0);
 });
});

describe('reply pools and inbox',()=>{
 it('appends migration 2 without changing existing items',()=>{
  const db=new Database(':memory:'); db.exec(migrations[0]); seed(db); db.exec(migrations[1]);
  expect(db.prepare('SELECT question FROM items').get()).toEqual({question:'Question'});
  expect(db.prepare('SELECT * FROM pool_entries').all()).toEqual([]); db.close();
 });
 it('adds empty attachments to existing items',()=>{ const db=new Database(':memory:'); const at=migrations.findIndex(m=>m.startsWith('ALTER TABLE items ADD COLUMN attachments')); migrations.slice(0,at).forEach(m=>db.exec(m)); seed(db); db.exec(migrations[at]!); expect(db.prepare('SELECT attachments FROM items').get()).toEqual({attachments:'[]'}); db.close(); });
 it('uses wake and pending notification indexes',()=>{
  const db=new Database(':memory:'); db.exec(migrations.join('\n'));
  const insert=db.prepare("INSERT INTO items(id,kind,thread_id,status,question,created_at,updated_at,notify_state,snoozed_until) VALUES (?,'mine','t','waiting','q',1,1,?,?)");
  db.transaction(()=>{for(let i=0;i<1000;i++) insert.run('ans_'+i,Number(i===500),i===500?100:null);})();
  db.exec('ANALYZE');
  const plan=(sql:string)=>db.prepare('EXPLAIN QUERY PLAN '+sql).all().map((r:any)=>r.detail).join(' ');
  expect(plan('SELECT min(snoozed_until) FROM items WHERE snoozed_until IS NOT NULL')).toContain('items_snoozed_until');
  expect(plan('SELECT id FROM items WHERE notify_state=1 ORDER BY rowid')).toContain('items_notify_pending');
  db.close();
 });
 it('builds exact Markdown, with empty lines and notes, and enforces caps',()=>{
  expect(buildReplyMessage([{quote:'**bold**\n\nlast',note:'note'},{quote:'only',note:''}])).toBe('> **bold**\n>\n> last\n\nnote\n\n> only');
  expect(()=>buildReplyMessage([{quote:'x'.repeat(20001),note:''}])).toThrow('20,000');
  expect(()=>buildReplyMessage([{quote:'x'.repeat(20000),note:'x'.repeat(12000)}])).toThrow('32,000');
 });
 it('previews another thread\'s message as "Sender: text", not its [bb message from …] header',async()=>{
  const {harness,db}=setup(undefined,async (args:any)=>(args?.threadIds ?? []).filter((id:string)=>id==='thr_c').map(()=>makeThreadResponse({id:'thr_c',projectId:'p',title:'Manager'})));
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_w','update','t','waiting','[bb message from thread:thr_c] **Review** done',1,'agent','thr_c',1,1)").run();
  expect(((await harness.behavior.callRpc('recipients',{})) as any).recipients[0].preview).toBe('Manager: Review done');
 });
 it('previews a plugin\'s or an automation\'s message under the plugin\'s name, without the header or the sender tag',async()=>{
  const {harness,db}=setup();
  harness.sdk.stub('plugins.list',async()=>({plugins:[{id:'example-board',name:'Example Board'},{id:'automations',name:'Automations'}]}) as any);
  const preview=async(text:string)=>{db.prepare('DELETE FROM items').run(); db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_p','update','t','waiting',?,1,'plugin','x',1,1)").run(text); return ((await harness.behavior.callRpc('recipients',{})) as any).recipients[0].preview;};
  expect(await preview('[bb message from plugin:example-board]\n\n`New comment`\n- Task: EXA-1')).toBe('Example Board: New comment Task: EXA-1');
  expect(await preview('[bb automation due:auto_example]\n\n[example-check] Monday check')).toBe('Automations: Monday check');
  expect(await preview('[bb message from plugin:example-board] [EXA-1] ready')).toBe('Example Board: [EXA-1] ready');
  expect(await preview('[bb message from plugin:gone-plugin] Hello')).toBe('gone-plugin: Hello');
 });
 it('cleans contact previews with full thread ids, links, emphasis and sender headers',async()=>{
  const {harness,db}=setup(undefined,async (args:any)=>(args?.threadIds ?? []).map((id:string)=>makeThreadResponse({id,projectId:'p',title:id==='thr_manager-one' ? 'Manager' : 'Worker'})));
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_inline','update','t','waiting',?,1,'agent','thr_manager-one',1,1)").run('[bb message from thread:thr_manager-one] **Review** [docs](https://example.com) @thread:thr_worker_two#msg=4 /optimize');
  expect(((await harness.behavior.callRpc('recipients',{})) as any).recipients[0].preview).toBe('Manager: Review docs @Worker /optimize');
 });
 it('previews the work of a Spawn Gate launch without its admission lines',async()=>{
  const {harness,db}=setup();
  harness.sdk.stub('plugins.list',async()=>({plugins:[{id:'spawn-gate',name:'Spawn Gate'}]}));
  const prompt = `example-launch v1 card=EXA-1 role=reviewer\nagent-admission v1 token=${'0'.repeat(64)}\n\nReview the proposed change.`;
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_gate','update','t','waiting',?,1,'plugin','spawn-gate',1,1)").run(prompt);
  expect(((await harness.behavior.callRpc('recipients',{})) as any).recipients[0].preview).toBe('Spawn Gate: Review the proposed change.');
  expect(db.prepare("SELECT question FROM items WHERE id='ans_gate'").get()).toEqual({question:prompt});
 });
 it('marks Slack contacts by request id without service prefixes or Slack text on the server',async()=>{
  const {harness,db}=setup();
  harness.sdk.stub('plugins.list',async()=>({plugins:[{id:'spawn-gate',name:'Spawn Gate'},{id:'slack',name:'Slack'}]}));
  const id='23b124a2-2e28-49b8-9abc-def012345678';
  const spawnPrompt=`example-launch v1 card=EXA-1 role=worker\nagent-admission v1 token=${'0'.repeat(64)}\n\n[slack-question ${id}] New Slack message.`;
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_s1','update','t_spawn','waiting',?,1,'plugin','spawn-gate',1,1)").run(spawnPrompt);
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_s2','update','t_mgr','waiting',?,1,'plugin','slack',1,2)").run(`[bb message from plugin:slack]\n\n[slack-question ${id}] New Slack message.`);
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_other','update','t_other','waiting',?,1,'plugin','example-plugin',1,3)").run(`[bb message from plugin:example-plugin]\n\n[slack-question ${id}] from another plugin`);
  const byId=Object.fromEntries(((await harness.behavior.callRpc('recipients',{})) as any).recipients.map((r:any)=>[r.threadId,r]));
  expect(byId.t_spawn).toMatchObject({preview:'Slack message',slackQuestionId:id});
  expect(byId.t_mgr).toMatchObject({preview:'Slack message',slackQuestionId:id});
  expect(byId.t_other.slackQuestionId).toBeUndefined();
  expect(byId.t_other.preview).toContain('example-plugin');
  db.prepare("UPDATE items SET status='answered',answer='Replied in Slack.' WHERE id='ans_s2'").run();
  const after=Object.fromEntries(((await harness.behavior.callRpc('recipients',{})) as any).recipients.map((r:any)=>[r.threadId,r]));
  expect(after.t_mgr.preview).toBe('Replied in Slack.');
  expect(after.t_mgr.slackQuestionId).toBeUndefined();
 });
 it('hides HTML comment markers other plugins embed from contact previews',async()=>{
  const {harness,db}=setup();
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_marker','update','t','waiting',?,1,'plugin','work-board',1,1)").run('<!-- work-board-task:EXA-1 -->\nPick up EXA-1');
  expect(((await harness.behavior.callRpc('recipients',{})) as any).recipients[0].preview).toBe('Pick up EXA-1');
 });
 it('resolves an archived child named in a legacy failure notice without a stored source', async () => {
  const {harness,db} = setup(undefined, async () => []);
  harness.sdk.stub('threads.get', async ({ threadId }) => makeThreadResponse({ id: threadId, title: 'Archived child', archivedAt: 1 }));
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,trigger_kind,created_at,updated_at) VALUES ('ans_failed','update','t','answered',?,'system',1,1)")
    .run('[bb system]\n\n@thread:thr_example_child failed.\nReview the thread.');
  const result = await harness.behavior.callRpc('list', { view: 'all' });
  expect(result).toMatchObject({ items: [{ trigger: { kind: 'system', sourceTitle: 'Archived child' } }] });
 });
 it('counts an update as unread in contacts and views, never as waiting or saved, and refuses replies to it',async()=>{
  const {harness,db}=setup(), call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  db.prepare("INSERT INTO items(id,kind,thread_id,status,question,answer,answer_seq,trigger_kind,trigger_source,created_at,updated_at) VALUES ('ans_u','update','t','answered','[bb system] done','Report',5,'system','thr_c',1,1)").run();
  expect(await call('counts')).toMatchObject({unread:1,waiting:0,inbox:1});
  expect((await call('recipients')).recipients[0]).toMatchObject({threadId:'t',unread:1,preview:'Report'});
  expect((await call('list',{view:'unread'})).items[0]).toMatchObject({kind:'update',trigger:{kind:'system',sourceId:'thr_c',sourceTitle:'Thread title'}});
  for (const view of ['waiting','saved']) expect((await call('list',{view})).items).toHaveLength(0);
  expect((await call('list',{view:'all'})).items).toHaveLength(1);
  await expect(call('reply',{id:'ans_u',text:'ok'})).rejects.toThrow('cannot receive replies');
  await call('markThreadRead',{threadId:'t'}); expect((await call('counts')).inbox).toBe(0);
 });
 it('the badge drops answers already read in bb, keeps open agent questions, and ignores deleted threads',async()=>{
  const {harness,db}=setup(), call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  seed(db,'ans_a','mine','a'); db.prepare("UPDATE items SET status='answered',answer='x',answered_at=5 WHERE id='ans_a'").run();
  seed(db,'ans_q','for_me','a'); db.prepare("UPDATE items SET created_at=1 WHERE id='ans_q'").run();
  seed(db,'ans_gone','mine','gone'); db.prepare("UPDATE items SET status='answered',answer='y',thread_deleted=1 WHERE id='ans_gone'").run();
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds.map((id:string)=>makeThreadResponse({id,lastReadAt:10} as any)));
  expect(await call('counts')).toMatchObject({inbox:1,unread:0,forMe:1});
  expect(db.prepare("SELECT read_at FROM items WHERE id='ans_q'").get()).toEqual({read_at:null});
 });
 it('previews a quote reply by its note and a bare quote by its text, without Markdown markers',async()=>{
  const {harness,db}=setup(), call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  seed(db,'ans_a','mine','a'); db.prepare("UPDATE items SET question=? WHERE id='ans_a'").run('> Include the board export?\n> yes or no\n\nДа');
  seed(db,'ans_b','mine','b'); db.prepare("UPDATE items SET question=? WHERE id='ans_b'").run('> Only a quote');
  seed(db,'ans_c','mine','c'); db.prepare("UPDATE items SET question=? WHERE id='ans_c'").run('## Plan\n- first step');
  const previews=Object.fromEntries((await call('recipients')).recipients.map((r:any)=>[r.threadId,r.preview]));
  expect(previews).toEqual({a:'Да',b:'Only a quote',c:'Plan first step'});
 });
 it('groups unread recipients, orders them, keeps selected, and reads only inbox kinds',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','a'); seed(db,'ans_b','for_me','b'); seed(db,'ans_c','for_me','b'); seed(db,'ans_wait','mine','b'); seed(db,'ans_save','saved','b');
  db.prepare("UPDATE items SET status='answered',answer=?,updated_at=10 WHERE id='ans_a'").run('x'.repeat(200));
  db.prepare("UPDATE items SET updated_at=20 WHERE id='ans_b'").run();
  const call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  expect(await call('counts')).toMatchObject({inbox:3});
  const recipients=(await call('recipients')).recipients;
  // Open agent questions count on the contact too, so contacts add up to the nav badge.
  expect(recipients.map((r:any)=>[r.threadId,r.unread,r.lastAt])).toEqual([['b',2,20],['a',1,10]]);
  expect(recipients[1].preview).toHaveLength(160);
  // Reading a thread does not answer its open questions; they stay counted.
  await call('markThreadRead',{threadId:'a'});
  expect((await call('counts')).inbox).toBe(2);
  expect((await call('recipients')).recipients.map((r:any)=>[r.threadId,r.unread])).toEqual([['b',2],['a',0]]);
  expect(db.prepare("SELECT read_at FROM items WHERE id IN ('ans_wait','ans_save')").all()).toEqual([{read_at:null},{read_at:null}]);
 });
 it('keeps the open chat listed without items, but not once its thread is archived',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','a');
  const ids=async(selected:string)=>((await harness.behavior.callRpc('recipients',{selected})) as any).recipients.map((r:any)=>r.threadId);
  // A tracked thread without items sorts by when it was tracked, so a new one comes first.
  expect(await ids('fresh')).toEqual(['fresh','a']);
  db.prepare("INSERT INTO archived_threads VALUES ('fresh')").run();
  expect(await ids('fresh')).toEqual(['a']);
 });
 it('keeps recipient output across threads and projects',async()=>{
  const {harness,db}=setup();
  for(const [id,kind,thread,project] of [['ans_a','mine','a','p1'],['ans_b','for_me','b','p2'],['ans_c','mine','b','p2'],['ans_d','for_me','c','p1']] as const) {
    seed(db,id,kind,thread); db.prepare('UPDATE items SET project_id=?,updated_at=? WHERE id=?').run(project,{ans_a:10,ans_b:20,ans_c:30,ans_d:5}[id],id);
  }
  db.prepare("UPDATE items SET status='answered',answer='A answer' WHERE id='ans_a'").run();
  db.prepare("UPDATE items SET question='B question?' WHERE id='ans_b'").run();
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds.map((id:string)=>makeThreadResponse({id,title:id.toUpperCase(),projectId:id==='b'?'p2':'p1'})));
  harness.sdk.stub('projects.list',async()=>[{id:'p1',name:'One'},{id:'p2',name:'Two'}] as any);
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients).toEqual([
    {threadId:'b',threadTitle:'B',projectId:'p2',projectName:'Two',unread:1,questions:1,lastAt:30,preview:'B question?'},
    {threadId:'a',threadTitle:'A',projectId:'p1',projectName:'One',unread:1,questions:0,lastAt:10,preview:'A answer'},
  ]);
 });
 it('stores contact-list preferences in plugin settings and rejects anything else',async()=>{
  const {harness}=setup();
  expect(await harness.behavior.callRpc('setPreferences',{groupByProject:true})).toEqual({ok:true});
  for(const bad of [{usage:'never'},{notify:'off'},{groupByProject:'yes'}]) await expect(harness.behavior.callRpc('setPreferences',bad)).rejects.toThrow();
 });
 it('hides archived threads from the Inbox, counts and views until unarchived',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','a'); seed(db,'ans_b','for_me','b');
  db.prepare("UPDATE items SET status='answered',answer='x' WHERE id='ans_a'").run();
  const call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  expect((await call('recipients')).recipients.map((r:any)=>r.threadId).sort()).toEqual(['a']); // b only asked a question: no contact
  expect((await harness.behavior.emitThreadEvent('thread.archived',{thread:makeThreadResponse({id:'a'})})).errors).toEqual([]);
  expect((await call('recipients')).recipients.map((r:any)=>r.threadId)).toEqual([]);
  expect(await call('counts')).toMatchObject({unread:0,inbox:1});
  expect((await call('list',{view:'unread'})).items.map((i:any)=>i.id)).toEqual(['ans_b']);
  expect((await call('list',{view:'all'})).items.map((i:any)=>i.id).sort()).toEqual(['ans_a','ans_b']);
  await harness.behavior.emitThreadEvent('thread.unarchived',{thread:makeThreadResponse({id:'a'})});
  expect(await call('counts')).toMatchObject({unread:1,inbox:2});
 });
 it('uses inline comments in recipient previews and task titles',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','a');
  db.prepare("UPDATE items SET question=? WHERE id='ans_a'").run('@short\nContext for @short (resolved by plugin "inline-comments"):\n\nThe user attached this passage from the conversation to their message:\n\n> Quoted passage\n\nTheir comment on it: My comment');
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients[0].preview).toBe('My comment');
  let title=''; harness.sdk.stub('plugins.callRpc',async(args:any)=>{title=args.input.title;return {ok:true,task:{key:'TASK-1'}};});
  await harness.behavior.callRpc('createTask',{id:'ans_a',projectId:'p'});
  expect(title).toBe('My comment');
 });
 it('shows thread titles and link text in recipient previews',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine','a');
  db.prepare("UPDATE items SET status='answered',answer=? WHERE id='ans_a'").run('Sent **@thread:thr_mgr#msg=3** see [ACM-5](/plugins/work-board/work-board/task/ACM-5) and `x`');
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds.includes('thr_mgr') ? [makeThreadResponse({id:'thr_mgr',title:'Manager'})] : [makeThreadResponse({id:'a',title:'A'})]);
  expect((await harness.behavior.callRpc('recipients',{}) as any).recipients[0].preview).toBe('Sent @Manager see ACM-5 and x');
 });
 it('validates pool CRUD, revisions, ordering, missing threads and tags',async()=>{
  const {harness,db}=setup();
  harness.sdk.stub('threads.list',async()=>[makeThreadResponse({id:'a',title:'A',projectId:'p'}),makeThreadResponse({id:'b',title:'B',projectId:'p'})]);
  const call=(name:string,p:object={})=>harness.behavior.callRpc(name,p) as Promise<any>;
  const a=await call('poolAdd',{threadId:'a',quote:'a',quoteSeq:4});
  const b=await call('poolAdd',{threadId:'b',quote:'b'});
  db.prepare('UPDATE pool_entries SET created_at=1 WHERE id=?').run(a.id); db.prepare('UPDATE pool_entries SET created_at=2 WHERE id=?').run(b.id);
  const pools=(await call('pools')).pools; expect(pools.map((p:any)=>p.threadId)).toEqual(['a','b']);
  expect(pools[0]).toMatchObject({threadTitle:'A',projectId:'p',entries:[{revision:0,quoteSeq:4,note:''}]});
  expect(await call('poolUpdate',{id:a.id,note:'edit',revision:0})).toEqual({revision:1});
  await expect(call('poolUpdate',{id:a.id,note:'stale',revision:0})).rejects.toThrow('changed');
  await expect(call('poolAdd',{threadId:'a',quote:'x'.repeat(20001)})).rejects.toThrow('validation');
  expect(()=>inputs.poolAdd.parse({threadId:'a',quote:'x'.repeat(20001)})).toThrow('20,000');
  await call('poolRemove',a); expect((await call('pools')).pools).toHaveLength(1);
  harness.sdk.stub('threads.get',async()=>{throw {status:404};});
  await expect(call('poolAdd',{threadId:'missing',quote:'x'})).rejects.toBeDefined();
  expect(harness.inspection.experimental_rpcInvalidations.some(tags=>tags?.includes(POOLS_TAG))).toBe(true);
  expect(rpcContract.pools.tags).toBeDefined(); expect(rpcContract.recipients.tags).toBeDefined();
 });
 it('snapshots revisions, keeps edited and newly added entries, and commits linkage with deletes',async()=>{
  const gate=deferred<{ok:true;delivery:'queued'}>(),entered=deferred<void>();
  const {harness,db,send}=setup(vi.fn(async()=>{entered.resolve(); return gate.promise;}) as any); seed(db);
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  const a=await call('poolAdd',{threadId:'t',quote:'a',note:'first',itemId:'ans_one'});
  const b=await call('poolAdd',{threadId:'t',quote:'b',note:'second',itemId:'ans_one'});
  db.prepare('UPDATE pool_entries SET created_at=1 WHERE id=?').run(a.id); db.prepare('UPDATE pool_entries SET created_at=2 WHERE id=?').run(b.id);
  const pending=call('poolSend',{threadId:'t'}); await entered.promise;
  await call('poolUpdate',{id:a.id,note:'edited',revision:0});
  const c=await call('poolAdd',{threadId:'t',quote:'new'});
  await expect(call('reply',{id:'ans_one',text:'duplicate'})).rejects.toThrow('already sending');
  await expect(call('quoteReply',{threadId:'t',quote:'q',text:'duplicate'})).rejects.toThrow('already sending');
  await expect(call('poolSend',{threadId:'t'})).rejects.toThrow('already sending');
  expect(db.prepare('SELECT status FROM items').get()).toEqual({status:'open'});
  const observations:any[]=[];
  const off=harness.inspection.experimental_onRpcInvalidation(()=>observations.push({item:db.prepare('SELECT status,answer FROM items').get(),rows:db.prepare('SELECT id FROM pool_entries ORDER BY created_at,id').all()}));
  gate.resolve({ok:true,delivery:'queued'});
  expect(await pending).toEqual({delivery:'queued',sent:2,keptEdited:1}); off();
  expect(send.mock.calls[0][0]).toMatchObject({input:[{text:'> a\n\nfirst\n\n> b\n\nsecond'}]});
  expect(observations).toHaveLength(4); // pools, items, recipients and the queue link query, refreshed as the send guard is released
  for (const state of observations) {expect(state.item).toEqual({status:'replied',answer:'first\n\nsecond'}); expect(state.rows.map((r:any)=>r.id)).toEqual([a.id,c.id]);}
 });
 it('forwards attachments on quote replies and pooled sends',async()=>{
  const {harness,send}=setup(vi.fn(async()=>({ok:true,delivery:'sent'})));
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  const img={type:'localImage',path:'.bb/attachments/a.png',name:'a.png',mimeType:'image/png',sizeBytes:3};
  const doc={type:'localFile',path:'.bb/attachments/b.txt',name:'b.txt',sizeBytes:5,sourceProjectId:'p'};
  await call('quoteReply',{threadId:'t',quote:'q',text:'see file',attachments:[doc]});
  expect((send.mock.calls[0] as any[])[0].input).toEqual([{type:'text',mentions:[],text:'> q\n\nsee file'},{type:'localFile',path:doc.path,name:'b.txt',sizeBytes:5,sourceProjectId:'p'}]);
  await call('poolAdd',{threadId:'t',quote:'one',attachments:[img]}); await call('poolAdd',{threadId:'t',quote:'two',attachments:[doc]});
  expect((await call('pools',{})).pools[0].entries.map((e:any)=>e.attachments)).toEqual([[img],[doc]]);
  await call('poolSend',{threadId:'t'});
  expect((send.mock.calls[1] as any[])[0].input.slice(1)).toEqual([{type:'localImage',path:img.path},{type:'localFile',path:doc.path,name:'b.txt',sizeBytes:5,sourceProjectId:'p'}]);
  await expect(call('quoteReply',{threadId:'t',quote:'q',text:'',attachments:Array(11).fill(doc)})).rejects.toBeDefined();
 });
 it('counts an opened contact\'s open agent questions and drops the old questions filter',async()=>{
  const {harness,db}=setup();
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  const add=db.prepare("INSERT INTO items(id,kind,thread_id,status,question,answer,created_at,updated_at) VALUES (?,?,?,?,?,?,1,1)");
  add.run('ans_q','mine','a','answered','Ready?','a'); add.run('ans_f','for_me','c','open','Pick one',null); add.run('ans_r','for_me','d','replied','Pick two','B');
  // Threads that only asked the owner something are no contacts (they live in Questions), unless opened.
  expect((await call('recipients',{})).recipients.map((r:any)=>[r.threadId,r.unread])).toEqual([['a',1]]);
  expect((await call('recipients',{selected:'c'})).recipients.map((r:any)=>[r.threadId,r.unread])).toEqual([['a',1],['c',1]]);
  expect((await call('counts',{})).inbox).toBe(2);
  await expect(call('recipients',{questions:true})).rejects.toBeDefined();
  await expect(call('list',{view:'all',questions:true})).rejects.toBeDefined();
 });
 it('sends free pool messages without a quote and refuses an empty pool',async()=>{
  expect(buildReplyMessage([{quote:'q',note:'reply'},{quote:'',note:'extra'},{quote:'',note:'  '}])).toBe('> q\n\nreply\n\nextra');
  const {harness,send}=setup();
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  await call('poolAdd',{threadId:'t',quote:'',note:''});
  await expect(call('poolSend',{threadId:'t'})).rejects.toThrow('Nothing to send'); expect(send).not.toHaveBeenCalled();
 });
 it('maps send modes, holds drafts in the queue and rejects past times',async()=>{
  const {harness,send}=setup();
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  const at=Date.now()+3600e3;
  await call('quoteReply',{threadId:'t',quote:'q',text:'a',send:{mode:'steer'}});
  await call('quoteReply',{threadId:'t',quote:'q',text:'b',send:{mode:'draft'}});
  await call('quoteReply',{threadId:'t',quote:'q',text:'c',send:{mode:'queue',sendAt:at}});
  const args=send.mock.calls.map(c=>c[0] as any);
  expect(args.map(a=>[a.mode,a.pluginSubmission,a.sendAt])).toEqual([['steer-if-active',undefined,undefined],['queue-if-active',{pluginId:'agent-hub',data:{kind:'draft'}},undefined],['queue-if-active',undefined,at]]);
  await expect(call('quoteReply',{threadId:'t',quote:'q',text:'d',send:{mode:'queue',sendAt:Date.now()-1}})).rejects.toThrow('passed');
  const hook=harness.inspection.registrations.hooks['message.dispatch']!;
  const ctx=(submission:unknown,queued:unknown[]=[])=>({experimental_submission:submission,queuedMessages:queued,attempt:'start-turn',thread:{status:'idle'}}) as any;
  expect(await hook(ctx({pluginId:'agent-hub',data:{kind:'draft'}}))).toEqual({action:'wait',reason:'Draft'});
  expect(await hook(ctx(null,[{waitingOn:{kind:'plugin',pluginId:'agent-hub',reason:'Draft'}}]))).toEqual({action:'wait',reason:'Draft'});
  expect(await hook(ctx({pluginId:'drafts',data:{kind:'draft'}}))).toEqual({action:'proceed'});
  expect(await hook(ctx(null))).toEqual({action:'proceed'});
 });
 it('keeps failed sends, never retries, and checks total size before sending',async()=>{
  const {harness,db,send}=setup(vi.fn(async()=>{throw new Error('network');}));
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  await call('poolAdd',{threadId:'t',quote:'q'});
  await expect(call('poolSend',{threadId:'t'})).rejects.toThrow('Delivery uncertain');
  expect(db.prepare('SELECT count(*) n FROM pool_entries').get()).toEqual({n:1}); expect(send).toHaveBeenCalledTimes(1);
  await call('poolAdd',{threadId:'t',quote:'x'.repeat(20000),note:'x'.repeat(8000)});
  await call('poolAdd',{threadId:'t',quote:'x'.repeat(5000)});
  await expect(call('poolSend',{threadId:'t'})).rejects.toThrow('32,000'); expect(send).toHaveBeenCalledTimes(1);
 });
 it('links quote replies, allows follow-ups, uses quotes for empty notes and checks sources',async()=>{
  const {harness,db}=setup(); seed(db); seed(db,'ans_other','for_me','other');
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p) as Promise<any>;
  await expect(call('quoteReply',{threadId:'t',quote:'q',text:'',itemId:'ans_other'})).rejects.toThrow('this thread');
  await call('quoteReply',{threadId:'t',quote:'q',text:'',itemId:'ans_one'});
  expect(db.prepare("SELECT status,answer,answer_source FROM items WHERE id='ans_one'").get()).toEqual({status:'replied',answer:'q',answer_source:'user'});
  await call('quoteReply',{threadId:'t',quote:'q',text:'follow-up',itemId:'ans_one'});
  expect(db.prepare("SELECT answer FROM items WHERE id='ans_one'").get()).toEqual({answer:'q'});
  await call('poolAdd',{threadId:'other',quote:'one',itemId:'ans_other'}); await call('poolAdd',{threadId:'other',quote:'two',itemId:'ans_other'});
  await call('poolSend',{threadId:'other'});
  expect(db.prepare("SELECT answer FROM items WHERE id='ans_other'").get()).toEqual({answer:'one\n\ntwo'});
 });
 it('shares guard when reply starts first, including another item in the thread',async()=>{
  const gate=deferred<{ok:true;delivery:'sent'}>(),entered=deferred<void>();
  const {harness,db}=setup(vi.fn(async()=>{entered.resolve();return gate.promise;}) as any);seed(db);seed(db,'ans_two');
  const call=(name:string,p:object)=>harness.behavior.callRpc(name,p);
  const first=call('reply',{id:'ans_one',text:'yes'});await entered.promise;
  for(const [name,p] of [['reply',{id:'ans_two',text:'yes'}],['quoteReply',{threadId:'t',quote:'q',text:''}],['poolSend',{threadId:'t'}]] as const) await expect(call(name,p)).rejects.toThrow('already sending');
  gate.resolve({ok:true,delivery:'sent'});await first;
 });
 it('removes pools on deletion and authoritative removal even for pool-only threads',async()=>{
  const {harness,db,bb}=setup();
  await harness.behavior.callRpc('poolAdd',{threadId:'t',quote:'q'});
  await harness.behavior.emitThreadEvent('thread.deleted',{thread:makeThreadResponse({id:'t'})});
  expect(db.prepare('SELECT * FROM pool_entries').all()).toEqual([]);
  await harness.behavior.callRpc('poolAdd',{threadId:'other',quote:'q'});
  harness.sdk.stub('threads.get',async()=>{throw {status:404};});
  const driver=createDriver(bb,db,()=>{});
  await driver.reconcile(); await driver.dispose();
  expect(db.prepare('SELECT * FROM pool_entries').all()).toEqual([]);
 });
});

describe('ingestion driver',()=>{
 function driverSetup() {
  const host=createFakePluginHost({pluginId:'agent-hub',sdk:{threads:{get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'p'}),list:async()=>[],events:{list:async()=>[]}}}});
  const db=host.bb.storage.database(); db.exec(migrations.join("\n")); const invalidate=vi.fn();
  const driver=createDriver(host.bb,db,invalidate);
  cleanup.push(async()=>{await driver.dispose(); await host.harness.lifecycle.dispose();});
  return {...host,db,driver,invalidate};
 }

 it.each(['new','tracked','failed-first'])('suppresses first drain and not later answers: %s',async mode=>{
  const {harness,db,driver}=driverSetup();
  if(mode==='tracked') db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('t',0,0)").run();
  let fail=mode==='failed-first',phase=0;
  const events=(offset:number)=>[
   {seq:offset+1,type:'client/turn/requested',data:{initiator:'user',requestId:'r'+offset,input:[{type:'text',text:'Question?'}]}},
   {seq:offset+2,type:'turn/started',scope:{turnId:'turn'+offset},data:{}},
   {seq:offset+3,type:'turn/input/accepted',scope:{turnId:'turn'+offset},data:{clientRequestId:'r'+offset}},
   {seq:offset+4,type:'item/completed',scope:{turnId:'turn'+offset},data:{item:{type:'agentMessage',text:'Answer'}}},
   {seq:offset+5,type:'turn/completed',scope:{turnId:'turn'+offset},createdAt:Date.now()-120000,data:{status:'completed'}}
  ];
  harness.sdk.stub('threads.events.list',async(args:any)=>{
   if(fail) throw new Error('temporary');
   const all=events(phase*10);
   return args.order==='desc' ? [...all].reverse() : all.filter(e=>e.seq>Number(args.afterSeq ?? 0));
  });
  if(fail) {await expect(driver.schedule('t')).rejects.toThrow('temporary'); fail=false;}
  await driver.schedule('t');
  expect(db.prepare('SELECT notify_state FROM items').all()).toEqual([{notify_state:0}]);
  phase=1; await driver.schedule('t');
  expect(db.prepare('SELECT notify_state FROM items ORDER BY question_seq').all()).toEqual([{notify_state:0},{notify_state:1}]);
 });
 it('tells the open chat to reread its context ring when bb reports context usage, and only then',async()=>{
  const host=createFakePluginHost({pluginId:'agent-hub',sdk:{threads:{get:async({threadId})=>makeThreadResponse({id:threadId,projectId:'p'}),list:async()=>[],events:{list:async()=>[]}}}});
  const db=host.bb.storage.database(); db.exec(migrations.join("\n")); const onContext=vi.fn();
  const driver=createDriver(host.bb,db,()=>{},onContext);
  cleanup.push(async()=>{await driver.dispose(); await host.harness.lifecycle.dispose();});
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('t',5,0)").run();
  let next:any[]=[{seq:6,type:'item/completed',createdAt:1,data:{},scope:{kind:'thread'}}];
  host.harness.sdk.stub('threads.events.list',async(args:any)=>{ if (args.order!=='asc') return []; const page=next; next=[]; return page; });
  await driver.schedule('t'); expect(onContext).not.toHaveBeenCalled();
  next=[{seq:7,type:'thread/contextWindowUsage/updated',createdAt:2,data:{},scope:{kind:'thread'}}];
  await driver.schedule('t'); expect(onContext).toHaveBeenLastCalledWith('t',undefined);
  next=[{seq:8,type:'thread/compacted',createdAt:42,data:{},scope:{kind:'thread'}}];
  await driver.schedule('t'); expect(onContext).toHaveBeenLastCalledWith('t',42);
 });
 it('backfills descending pages then drains ascending, halving 413 pages at the same cursor',async()=>{
  const {harness,db,driver,invalidate}=driverSetup();
  const calls:any[]=[];
  harness.sdk.stub('threads.events.list',async(args:any)=>{
   calls.push(args);
   if (args.order==='desc' && args.limit==='100') throw {status:413};
   if (args.order==='desc') return [{seq:100,type:'client/turn/requested',createdAt:123,data:{initiator:'user',requestId:'r',input:[{type:'text',text:'question'}]},scope:{kind:'thread'}}];
   return [];
  });
  await driver.schedule('t');
  expect(calls.map(c=>[c.order,c.limit,c.afterSeq])).toEqual([['desc','100',undefined],['desc','50',undefined],['asc','100','100']]);
  // First sight reads only what ingest needs; catching up also reads context-usage events (they bump the ring's stamp).
  expect(calls.map(c=>c.types.includes('thread/contextWindowUsage/updated'))).toEqual([false,false,true]);
  expect(db.prepare('SELECT last_seq FROM threads_state').get()).toEqual({last_seq:100});
  expect(db.prepare('SELECT project_id,created_at FROM items').get()).toEqual({project_id:'p',created_at:123});
  expect(invalidate).toHaveBeenCalled();
 });
 it('invalidates once after a multi-page drain',async()=>{
  const {harness,db,driver,invalidate}=driverSetup();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('t',1,0)").run();
  const events=Array.from({length:101},(_,i)=>({seq:i+2,type:'client/turn/requested',data:{initiator:'user',requestId:'r'+i,input:[{type:'text',text:'Question '+i}]}}));
  harness.sdk.stub('threads.events.list',async(args:any)=>events.filter(e=>e.seq>Number(args.afterSeq)).slice(0,100));
  await driver.schedule('t');
  expect(db.prepare('SELECT count(*) n FROM items').get()).toEqual({n:101});
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(harness.inspection.sdk.callsTo('threads.events.list')).toHaveLength(2);
 });
 // Only agent_hub_defer defers: a reply stays the answer even while sub-sessions its turn started still run.
 it('keeps a turn answer while the children it started still run',async()=>{
  const kids=[{id:'k',createdAt:2000,status:'active'}], backfill=false;
  const {harness,db,driver}=driverSetup();
  const events=[
   {seq:1,type:'client/turn/requested',createdAt:1000,data:{initiator:'user',requestId:'r',input:[{type:'text',text:'Research?'}]}},
   {seq:2,type:'turn/started',scope:{turnId:'u'},data:{}},
   {seq:3,type:'turn/input/accepted',scope:{turnId:'u'},data:{clientRequestId:'r'}},
   {seq:4,type:'item/completed',scope:{turnId:'u'},data:{item:{type:'agentMessage',text:'Research started, I will report'}}},
   {seq:5,type:'turn/completed',scope:{turnId:'u'},data:{status:'completed'}},
  ];
  let shown=backfill?events:[];
  harness.sdk.stub('threads.events.list',async(args:any)=>args.order==='desc' ? [...shown].reverse() : shown.filter(e=>e.seq>Number(args.afterSeq ?? 0)));
  harness.sdk.stub('threads.list',async(args:any)=>args.parentThreadId==='t' ? kids.map(k=>makeThreadResponse({parentThreadId:'t',...k} as any)) : []);
  await driver.schedule('t'); shown=events; await driver.schedule('t');
  const item=db.prepare("SELECT status,interim,answer,read_at,wait_children FROM items").get();
  expect(item).toEqual(expect.objectContaining({status:'answered',answer:'Research started, I will report',wait_children:null}));
 });
 it('skips archived and unchanged tracked threads using reconcile metadata',async()=>{
  const {harness,db,driver}=driverSetup();
  const eventThreads:string[]=[];
  for(const id of ['archived','unchanged','changed']) db.prepare('INSERT INTO threads_state(thread_id,last_seq,updated_at,ingested_thread_updated_at) VALUES (?,1,0,100)').run(id);
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds ? [makeThreadResponse({id:'archived',updatedAt:200,archivedAt:1}),makeThreadResponse({id:'unchanged',updatedAt:100}),makeThreadResponse({id:'changed',updatedAt:101,projectId:'p'})] : []);
  harness.sdk.stub('threads.events.list',async(args:any)=>{eventThreads.push(args.threadId);return [];});
  await driver.reconcile();
  expect(harness.inspection.sdk.callsTo('threads.get')).toHaveLength(0);
  expect(eventThreads).toEqual(['changed']);
  expect(db.prepare("SELECT thread_id FROM archived_threads").all()).toEqual([{thread_id:'archived'}]);
 });
 it('marks a thread adopted while the plugin was down as a sub-session',async()=>{
  const {harness,db,driver}=driverSetup();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at,ingested_thread_updated_at) VALUES ('thr_example',1,0,100)").run();
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds ? [makeThreadResponse({id:'thr_example',updatedAt:100,parentThreadId:'thr_example_parent'})] : []);
  harness.sdk.stub('threads.events.list',async()=>[]);
  await driver.reconcile();
  expect(db.prepare("SELECT thread_id FROM sub_threads").all()).toEqual([{thread_id:'thr_example'}]);
 });
 it('lists a former sub-session as a contact again once bb clears its parent',async()=>{
  const {harness,db,driver}=driverSetup();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at,ingested_thread_updated_at) VALUES ('thr_example',1,0,100)").run();
  db.prepare("INSERT INTO sub_threads VALUES ('thr_example')").run();
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds ? [makeThreadResponse({id:'thr_example',updatedAt:100})] : []);
  harness.sdk.stub('threads.events.list',async()=>[]);
  await driver.reconcile();
  expect(db.prepare("SELECT thread_id FROM sub_threads").all()).toEqual([]);
 });
 it('records an archived thread that bb leaves out of the list, without ingesting it',async()=>{
  const {harness,db,driver}=driverSetup();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at,ingested_thread_updated_at) VALUES ('thr_example',1,0,100)").run();
  harness.sdk.stub('threads.list',async()=>[]);
  harness.sdk.stub('threads.get',async()=>makeThreadResponse({id:'thr_example',updatedAt:200,archivedAt:150}));
  const eventThreads:string[]=[]; harness.sdk.stub('threads.events.list',async(args:any)=>{eventThreads.push(args.threadId);return [];});
  await driver.reconcile();
  expect(eventThreads).toEqual([]);
  expect(db.prepare("SELECT thread_id FROM archived_threads").all()).toEqual([{thread_id:'thr_example'}]);
 });
 it('persists oversized errors without moving the cursor and retries without another event',async()=>{
  vi.useFakeTimers(); const {harness,db,driver}=driverSetup();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('t',42,0)").run();
  let fail=true; const limits:string[]=[];
  harness.sdk.stub('threads.events.list',async(args:any)=>{limits.push(args.limit); if(fail) throw {status:413}; return [];});
  await expect(driver.schedule('t')).rejects.toThrow('oversized event after seq 42');
  expect(limits).toEqual(['100','50','25','12','6','3','1']);
  expect(db.prepare('SELECT last_seq,last_error FROM threads_state').get()).toMatchObject({last_seq:42,last_error:'Error: oversized event after seq 42'});
  fail=false; await vi.advanceTimersByTimeAsync(30000);
  expect(limits.at(-1)).toBe('100'); expect(db.prepare('SELECT last_error FROM threads_state').get()).toEqual({last_error:null});
 });
 it('coalesces triggers and limits drains to two globally',async()=>{
  const {harness,driver}=driverSetup();
  const gates=[deferred<void>(),deferred<void>()]; const both=deferred<void>();
  let active=0,max=0,started=0;
  const calls:string[]=[];
  harness.sdk.stub('threads.events.list',async(args:any)=>{
   if(args.order==='desc') return [];
   calls.push(args.threadId); active++; max=Math.max(max,active);
   const index=started++; if(started===2) both.resolve();
   if(index<2) await gates[index].promise;
   active--; return [];
  });
  const a=driver.schedule('a'), b=driver.schedule('b'), c=driver.schedule('c');
  await both.promise;
  driver.schedule('a'); driver.schedule('a');
  expect(max).toBe(2); gates.forEach(g=>g.resolve());
  await Promise.all([a,b,c]);
  expect(max).toBe(2); expect(calls.filter(id=>id==='a')).toHaveLength(2);
 });
 it('waits for an in-flight drain before deleting and refuses tools for missing threads',async()=>{
  const {harness,db,driver}=driverSetup(); const entered=deferred<void>(), gate=deferred<void>();
  seed(db,'ans_mine','mine'); seed(db,'ans_saved','saved');
  let missing=false;
  harness.sdk.stub('threads.get',async()=>{if(missing) throw {status:404}; return makeThreadResponse({id:'t'});});
  harness.sdk.stub('threads.events.list',async()=>{entered.resolve(); await gate.promise; return [];});
  const drain=driver.schedule('t'); await entered.promise;
  const deletion=driver.deleteThread('t');
  expect(db.prepare('SELECT count(*) AS n FROM items').get()).toEqual({n:2});
  gate.resolve(); await drain; await deletion;
  expect(db.prepare('SELECT kind,thread_deleted FROM items').all()).toEqual([{kind:'saved',thread_deleted:1}]);
  missing=true;
  await expect(driver.withThread('t',()=>{throw new Error('must not mutate');})).rejects.toThrow('thread not found');
 });
 it('confirms omitted tracked threads and preserves data on transient get failures',async()=>{
  const {harness,db,driver}=driverSetup();
  for(const id of ['deleted','transient','hidden']) {seed(db,'ans_'+id,'mine',id); db.prepare('INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES (?,1,0)').run(id);}
  harness.sdk.stub('threads.list',async(args:any)=>args.threadIds ? [makeThreadResponse({id:'hidden'})] : []);
  harness.sdk.stub('threads.get',async({threadId}:any)=>{if(threadId==='deleted') throw {status:404}; if(threadId==='transient') throw {status:503}; return makeThreadResponse({id:threadId});});
  await driver.reconcile();
  expect(db.prepare('SELECT thread_id FROM items ORDER BY thread_id').all()).toEqual([{thread_id:'hidden'},{thread_id:'transient'}]);
  const calls=harness.inspection.sdk.callsTo('threads.list'); expect(calls.length).toBe(2);
 });
 it('discovers only recent threads and stops after five pages',async()=>{
  const {harness,db,driver}=driverSetup(); let pages=0;
  harness.sdk.stub('threads.list',async(args:any)=>{pages++; return Array.from({length:200},(_,i)=>makeThreadResponse({id:`t${args.offset+i}`,updatedAt: i===0 ? Date.now() : 0}));});
  await driver.reconcile(); expect(pages).toBe(5);
  expect(db.prepare('SELECT count(*) AS n FROM threads_state').get()).toEqual({n:5});
 });
});

describe('0.3 server attention',()=>{
 it('uses the attention set for counts, list, recipients and bulk undo',async()=>{
  const {harness,db}=setup(),call=async(name:string,input:object={})=>await harness.behavior.callRpc(name,input) as any;
  seed(db,'ans_fail','mine','failed'); seed(db,'ans_read','mine','read'); seed(db,'ans_ask','for_me','asked'); seed(db,'ans_sleep','for_me','sleep');
  db.prepare("UPDATE items SET failed_at=2,attempt_request_id='retry' WHERE id='ans_fail'").run();
  db.prepare("UPDATE items SET status='answered',read_at=3 WHERE id='ans_read'").run();
  db.prepare("UPDATE items SET snoozed_until=? WHERE id='ans_sleep'").run(Date.now()+100000);
  expect((await call('counts')).inbox).toBe(2);
  expect((await call('list',{view:'unread'})).items.map((i:any)=>i.id).sort()).toEqual(['ans_ask','ans_fail']);
  const recipients=(await call('recipients')).recipients;
  expect(recipients).toHaveLength(2); expect(recipients.map((r:any)=>r.unread)).toEqual([1,0]);
  expect(recipients.find((r:any)=>r.threadId==='failed').preview).toBe('Turn failed: Question');
  // The open agent question stays until answered.
  const batch=await call('markRead',{all:true}); expect(batch.count).toBe(1);
  expect(await call('undoRead',{batch:batch.batch})).toEqual({ok:true,count:1});
  const threadBatch=await call('markThreadRead',{threadId:'failed'}); expect(threadBatch.count).toBe(1);
  db.prepare('UPDATE items SET read_at=? WHERE read_batch=?').run(Date.now()-600001,threadBatch.batch);
  expect((await call('undoRead',{batch:threadBatch.batch})).count).toBe(0);
 });
 it('keeps interim answers waiting and clears the flag explicitly',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine');
  db.prepare("UPDATE items SET status='answered',answer='later',answer_seq=7,likely_interim=1,notify_state=1,answered_at=8").run();
  await harness.behavior.callRpc('setInterim',{id:'ans_a',value:false});
  expect((db.prepare('SELECT likely_interim FROM items').get() as any).likely_interim).toBe(0);
  await harness.behavior.callRpc('keepWaiting',{id:'ans_a'});
  expect(db.prepare('SELECT status,interim,interim_seq,answer,answered_at,notify_state FROM items').get()).toEqual({status:'deferred',interim:'later',interim_seq:7,answer:null,answered_at:null,notify_state:0});
  await expect(harness.behavior.callRpc('keepWaiting',{id:'ans_a'})).rejects.toThrow();
 });
 it('validates options, stores trimmed options and enters attention',async()=>{
  const {harness,db}=setup();
  for(const options of [[],['a',' a '],['x'.repeat(201)],Array(7).fill('a')]) await expect(harness.behavior.callAgentTool('agent_hub_ask',{question:'Pick',options},{threadId:'t'})).rejects.toThrow();
  for(const extra of [{recommended:'Maybe'},{reason:'why'},{options:undefined,recommended:'Yes'}]) await expect(harness.behavior.callAgentTool('agent_hub_ask',{question:'Pick',options:['Yes','No'],...extra},{threadId:'t'})).rejects.toThrow();
  const id=await harness.behavior.callAgentTool('agent_hub_ask',{question:'Pick',options:[' Yes ','x'.repeat(200)],recommended:' Yes',reason:'Cheaper'},{threadId:'t'});
  expect(db.prepare('SELECT options,recommended,recommend_reason,notify_state FROM items WHERE id=?').get(id)).toEqual({options:JSON.stringify(['Yes','x'.repeat(200)]),recommended:'Yes',recommend_reason:'Cheaper',notify_state:0});
  expect((await harness.behavior.callRpc('list',{view:'for_me'}) as any).items[0]).toMatchObject({recommended:'Yes',recommendReason:'Cheaper'});
 });
 it('asks several questions at once or with checkboxes through one form',async()=>{
  const {harness,db}=setup(), ask=(p:object)=>harness.behavior.callAgentTool('agent_hub_ask',p,{threadId:'t'});
  for(const bad of [{question:'Pick',multiSelect:true},{question:'Pick',questions:[{question:'One'}]},{question:'Pick',options:['a'],questions:[{question:'One'},{question:'Two'}]},
    {question:'Pick',questions:[{question:'One',multiSelect:true},{question:'Two'}]},{question:'Pick',questions:[{question:'One',options:['a'],recommended:'b'},{question:'Two'}]}]) await expect(ask(bad)).rejects.toThrow();
  const multi=await ask({question:'Which?',options:['A','B'],multiSelect:'true',recommended:'B'});
  expect(db.prepare('SELECT question,options,questions FROM items WHERE id=?').get(multi)).toEqual({question:'Which?',options:'null',questions:JSON.stringify([{id:'q1',prompt:'Which?',options:[{value:'A',label:'A'},{value:'B',label:'B',description:'Recommended'},{value:'Your call',label:'Your call',description:'Let the agent decide'}],multiSelect:true,allowFreeText:true,required:false}])});
  const composite=await ask({question:'Setup',questions:[{question:'Name?',header:'Name'},{question:'Colors?',options:['Red','Blue'],multiSelect:true}]});
  expect(db.prepare('SELECT question FROM items WHERE id=?').get(composite)).toEqual({question:'Setup\n\n1. **Name.** Name?\n2. Colors?'});
  const item=(await harness.behavior.callRpc('list',{view:'for_me'}) as any).items.find((i:any)=>i.id===composite);
  expect(item.questions.map((q:any)=>[q.id,q.shortLabel,q.multiSelect,q.options?.length])).toEqual([['q1','Name',false,1],['q2',undefined,true,3]]);
 });
 it('retries the latest attempt and handles live pre-acceptance failures',async()=>{
  const {harness,db}=setup(); seed(db,'ans_a','mine');
  db.prepare("UPDATE items SET request_id='a',attempt_request_id='b'").run();
  db.prepare("INSERT INTO request_aliases VALUES ('t','b','ans_a')").run();
  await harness.behavior.emitThreadEvent('turn.failed',{threadId:'t',requestId:'b',turnId:null,inputAccepted:false,attemptNumber:2,errorInfo:null,rateLimits:null,originPluginId:null});
  const retry=vi.fn(async()=>({})); harness.sdk.stub('threads.retry',retry as any);
  await harness.behavior.callRpc('retryTurn',{id:'ans_a'});
  expect(retry).toHaveBeenCalledWith({threadId:'t',turnRequestId:'b'});
 });
 it('consumes snoozes, clamps long timers, re-arms and disposes',async()=>{
  vi.useFakeTimers(); const {harness,db}=setup(); seed(db,'ans_a'); seed(db,'ans_b');
  const call=(id:string,until:number|null)=>harness.behavior.callRpc('snooze',{id,until});
  await expect(call('ans_a',Date.now())).rejects.toThrow();
  await expect(call('ans_a',Date.now()+30*86400000+1)).rejects.toThrow();
  await call('ans_a',Date.now()+30*86400000);
  await vi.advanceTimersByTimeAsync(2147483647);
  expect((db.prepare("SELECT snoozed_until FROM items WHERE id='ans_a'").get() as any).snoozed_until).not.toBeNull();
  await call('ans_b',Date.now()+1000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(db.prepare("SELECT snoozed_until,notify_state FROM items WHERE id='ans_b'").get()).toEqual({snoozed_until:null,notify_state:0});
  await call('ans_a',null);
  expect((db.prepare("SELECT notify_state FROM items WHERE id='ans_a'").get() as any).notify_state).toBe(0);
  await call('ans_a',Date.now()+1000);
  await harness.lifecycle.dispose(); await vi.advanceTimersByTimeAsync(2000);
  expect(vi.getTimerCount()).toBe(0);
 });
 it('consumes overdue snoozes at startup',async()=>{
  const host=createFakePluginHost({pluginId:'agent-hub',sdk:{threads:{list:async()=>[]}}});
  const db=host.bb.storage.database(); host.bb.storage.migrate(db,migrations); seed(db);
  db.prepare('UPDATE items SET snoozed_until=1,read_at=2').run();
  plugin(host.bb); cleanup.push(()=>host.harness.lifecycle.dispose());
  expect(db.prepare('SELECT snoozed_until,read_at,notify_state FROM items').get()).toEqual({snoozed_until:null,read_at:null,notify_state:1});
 });
 it('validates Work Board output and stores task keys',async()=>{
  const {harness,db}=setup(); seed(db);
  const rpc=vi.fn(async(args:any)=>args.method==='listProjects' ? {projects:[{id:'p',name:'Project',prefix:'TASK'}]} : {ok:true,task:{key:'TASK-1'}});
  harness.sdk.stub('plugins.callRpc',rpc as any);
  expect(await harness.behavior.callRpc('workBoardProjects',{})).toEqual({available:true,projects:[{id:'p',name:'Project',prefix:'TASK'}]});
  expect(await harness.behavior.callRpc('createTask',{id:'ans_one',projectId:'p'})).toEqual({key:'TASK-1'});
  expect((db.prepare('SELECT task_key FROM items').get() as any).task_key).toBe('TASK-1');
  rpc.mockImplementation(async()=>({ok:false,error:{message:'Denied'}}) as any);
  await expect(harness.behavior.callRpc('createTask',{id:'ans_one',projectId:'p'})).rejects.toThrow('Denied');
  rpc.mockImplementation(async()=>{throw new Error('missing');});
  expect(await harness.behavior.callRpc('workBoardProjects',{})).toEqual({available:false,projects:[]});
 });
});

it('sends only selected pool IDs and keeps other entries', async () => {
  const { harness, db, send } = setup(vi.fn(async () => ({ ok: true, delivery: 'sent' }))); seed(db);
  const call = (name: string, input: object) => harness.behavior.callRpc(name, input) as Promise<any>;
  const first = await call('poolAdd', { threadId: 't', quote: 'first', note: 'one', itemId: 'ans_one' });
  const second = await call('poolAdd', { threadId: 't', quote: 'second', note: 'two', itemId: 'ans_one' });
  await call('poolSend', { threadId: 't', ids: [first.id] });
  expect((send.mock.calls[0] as any[])[0].input[0].text).toBe('> first\n\none');
  expect((await call('pools', {})).pools[0].entries.map((entry: any) => entry.id)).toEqual([second.id]);
});
it('updates pool attachments with revision checks and forwards steer', async () => {
  const { harness, send } = setup();
  const call = (name: string, input: object) => harness.behavior.callRpc(name, input) as Promise<any>;
  const { id } = await call('poolAdd', { threadId: 't', quote: '', note: 'Ready' });
  const attachments = [{ type: 'localFile', path: 'file.txt', name: 'file.txt' }];
  await call('poolUpdate', { id, note: 'Ready', attachments, revision: 0 });
  await expect(call('poolUpdate', { id, note: 'Stale', attachments: [], revision: 0 })).rejects.toThrow('changed');
  expect((await call('pools', {})).pools[0].entries[0].attachments).toEqual(attachments);
  await call('poolSend', { threadId: 't', ids: [id], send: { mode: 'steer' } });
  expect((send.mock.calls[0] as any[])[0]).toMatchObject({ mode: 'steer-if-active', input: [{ type: 'text' }, { type: 'localFile', path: 'file.txt' }] });
});

it('reads a thread\'s cost from Tokenomos and stays quiet when it is missing', async () => {
  const {harness}=setup(), cost={usd:1.5,tokens:{freshIn:1,cacheRead:2,cacheWrite:3,output:4},estimated:false,partial:false};
  let input:any; harness.sdk.stub('plugins.callRpc',async(args:any)=>{input=args;return {priceVersion:'v1',threads:[{threadId:'thr_a',own:cost,total:{...cost,usd:2},descendantCount:2,updatedAt:1}]};});
  expect(await harness.behavior.callRpc('threadCost',{threadId:'thr_a'})).toEqual({available:true,own:cost,total:{...cost,usd:2},descendantCount:2});
  expect(input).toMatchObject({pluginId:'tokenomos',method:'costs.threads',input:{threadIds:['thr_a'],includeDescendants:true}});
  harness.sdk.stub('plugins.callRpc',async()=>{throw new Error('Plugin tokenomos is not installed');});
  expect(await harness.behavior.callRpc('threadCost',{threadId:'thr_a'})).toEqual({available:false,own:null,total:null,descendantCount:0});
});

it('reads today, week and model cost from Tokenomos and reports it unavailable when missing', async () => {
  const {harness}=setup(), cost={usd:1.5,tokens:{freshIn:1,cacheRead:2,cacheWrite:3,output:4},estimated:false,partial:false}, model={provider:'p',model:'m',cost,calls:2};
  const inputs:any[]=[]; harness.sdk.stub('plugins.callRpc',async(args:any)=>{inputs.push(args); return {priceVersion:'v1',cost:{...cost,usd:inputs.length},threadCount:1,updatedAt:1,...(args.input.breakdown?{models:[model]}:{})};});
  const out:any=await harness.behavior.callRpc('threadCostDetails',{threadId:'thr_a',today:100,week:50});
  expect(inputs.map(i=>i.input)).toEqual([{spans:[{threadId:'thr_a',from:100,to:null}],includeDescendants:true},{spans:[{threadId:'thr_a',from:50,to:null}],includeDescendants:true},{threadIds:['thr_a'],includeDescendants:true,breakdown:true}]);
  expect(inputs[0]).toMatchObject({pluginId:'tokenomos',method:'costs.sum'}); expect(inputs[0].signal).toBeDefined();
  expect(out).toMatchObject({available:true,today:{usd:1},week:{usd:2},models:[model]});
  harness.sdk.stub('plugins.callRpc',async()=>{throw new Error('Plugin tokenomos is not installed');});
  expect(await harness.behavior.callRpc('threadCostDetails',{threadId:'thr_a',today:100,week:50})).toEqual({available:false,today:null,week:null,models:[]});
});

it('lists only the owner’s own messages in a chat and marks the answers to questions', async () => {
 const {db,harness}=setup(); seed(db,'ans_ask','for_me');
 const turn=(seq:number,text:string,data:object={})=>({seq,type:'client/turn/requested',data:{initiator:'user',senderThreadId:null,originPluginId:null,requestId:`r${seq}`,input:[{type:'text',text}],...data}});
 applyEvents(db,'t',[
  turn(2,'Own request'), turn(3,'From a session',{senderThreadId:'thr_other'}), turn(4,'From a plugin',{originPluginId:'work-board'}), turn(5,'[sweep] From a script'),
  turn(6,'/compact',{input:[{type:'text',text:'/compact',mentions:[{start:0,end:8,resource:{kind:'command'}}]}]}), turn(7,'> Question\n\nYes'),
 ]);
 applyEvents(db,'sub',[turn(1,'Parent brief',{source:'spawn'}), turn(9,'Owner in a sub-session')],null,0,false);
 expect(await harness.behavior.callRpc('ownMessages',{threadId:'t'})).toEqual({messages:[{seq:2,answer:false},{seq:7,answer:true}]});
 expect(await harness.behavior.callRpc('ownMessages',{threadId:'sub'})).toEqual({messages:[{seq:9,answer:false}]});
});
it('keeps a parent’s brief out of the owner’s messages, however the chat has moved since', async () => {
 const {db,harness}=setup();
 const moves:Record<string,object[]>={};
 harness.sdk.stub('threads.events.list',(async({threadId,types}:{threadId:string;types:string[]})=>types.includes('system/operation') ? moves[threadId] ?? [] : []) as any);
 const move=(previousParentThreadId:string|null,nextParentThreadId:string|null)=>({seq:5,type:'system/operation',data:{operation:'ownership_change',metadata:{previousParentThreadId,nextParentThreadId}}});
 const opening=(threadId:string)=>applyEvents(db,threadId,[1,9].map(seq=>({seq,type:'client/turn/requested',data:{initiator:'user',senderThreadId:null,originPluginId:null,requestId:`${threadId}${seq}`,source:seq===1 ? 'spawn' : 'tell',input:[{type:'text',text:'Message'}]}})));
 const seqs=async(threadId:string)=>((await harness.behavior.callRpc('ownMessages',{threadId})) as {messages:{seq:number}[]}).messages.map(m=>m.seq);
 // Stored as before this release: the chat moved to the top level, so nothing in the database says it was a sub-session.
 for (const id of ['promoted','started','adopted','attached']) opening(id);
 moves.promoted=[move('thr_parent',null)];
 moves.adopted=[move(null,'thr_parent')];
 db.prepare('INSERT INTO sub_threads VALUES (?),(?)').run('adopted','attached');
 expect(await seqs('promoted')).toEqual([9]);
 expect(await seqs('started')).toEqual([1,9]);
 // The owner started it and put it under a parent later: the opening message is still theirs.
 expect(await seqs('adopted')).toEqual([1,9]);
 expect(await seqs('attached')).toEqual([9]);
});
it('finds the owner’s older messages and tells answers from quotes, whether the question is stored or only in history', async () => {
 const {db,harness}=setup(); seed(db,'ans_card','for_me');
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,chat_asked,created_at,updated_at) VALUES ('ans_chat','for_me','t','open','All green. Merge it now?',140,1,1,1)").run();
 const turn=(seq:number,text:string,data:object={})=>({seq,createdAt:seq,type:'client/turn/requested',data:{initiator:'user',senderThreadId:null,originPluginId:null,requestId:`r${seq}`,input:[{type:'text',text}],...data}});
 const said=(seq:number,item:object)=>({seq,type:'item/completed',data:{item}});
 const replies=['Should I ship the release today?','A line nobody asked','Merge it now?',
  // The whole question with its context, as Agent Hub’s Reply quotes it.
  'The checks pass. Should I ship the release today?','All green. Merge it now?',
  // Asked only after these replies were sent.
  'Ready for the next one?'];
 // Each quote is replied once before the first stored message and once among the stored ones. The history takes more than
 // one page of requests, and more than one page of items after the question that only history holds.
 const history:Record<string,{seq:number}[]>={
  'client/turn/requested':[turn(1,'Old request'), turn(2,'> Question\n\nOld answer'), turn(3,'From a plugin',{originPluginId:'work-board'}),
   ...Array.from({length:120},(_,i)=>turn(4+i,'From a session',{senderThreadId:'thr_other'})),
   ...replies.map((quote,i)=>turn(300+i,`> ${quote}\n\nReply`))],
  'item/completed':[said(130,{type:'agentMessage',text:'The checks pass. Should I ship the release today?'}),
   ...Array.from({length:120},(_,i)=>said(131+i,{type:'commandExecution'}))],
 };
 let searches=0;
 harness.sdk.stub('threads.events.list',(async({types,beforeSeq,limit}:{types:string[];beforeSeq?:string;limit:string})=>{
  if (types[0]==='item/completed') searches++;
  return types.length===1 ? (history[types[0]!] ?? []).filter(e=>e.seq<Number(beforeSeq)).reverse().slice(0,Number(limit)) : [];
 }) as any);
 applyEvents(db,'t',[turn(1500,'Stored request'), ...replies.map((quote,i)=>turn(1501+i,`> ${quote}\n\nReply`))]);
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,created_at,updated_at) VALUES ('ans_later','for_me','t','open','Ready for the next one?',9000,9000)").run();
 const flag=(seq:number)=>(db.prepare("SELECT answers_ask FROM items WHERE kind='mine' AND question_seq=?").get(seq) as {answers_ask:number}).answers_ask;
 expect([flag(1501),flag(1503)]).toEqual([0,1]);
 const answers=[[1,false],[2,true],[300,true],[301,false],[302,true],[303,true],[304,true],[305,false],
  [1500,false],[1501,true],[1502,false],[1503,true],[1504,true],[1505,true],[1506,false]].map(([seq,answer])=>({seq,answer}));
 expect(await harness.behavior.callRpc('ownMessages',{threadId:'t'})).toEqual({messages:answers});
 const read=searches;
 expect(await harness.behavior.callRpc('ownMessages',{threadId:'t'})).toEqual({messages:answers});
 expect(searches).toBe(read);
});
it('looks up no question for a message already known to answer one', async () => {
 const {db,harness}=setup();
 const add=db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,answers_ask,created_at,updated_at) VALUES (?,'mine','t','answered','> Question\n\nYes',?,1,2,2)");
 for (let seq=1; seq<=20; seq++) add.run(`ans_${seq}`,seq);
 const prepare=vi.spyOn(db,'prepare');
 const out=await harness.behavior.callRpc('ownMessages',{threadId:'t'}) as {messages:{answer:boolean}[]};
 expect(out.messages.filter(m=>m.answer)).toHaveLength(20);
 expect(prepare.mock.calls.filter(([sql])=>sql.includes('instr(question'))).toHaveLength(0);
});
describe('owed answers', () => {
 const day=24*60*60*1000, now=10*day;
 function owedSeed(db:Database.Database,id:string,at=now-1000) {
  seed(db,id,'mine');
  db.prepare("UPDATE items SET status='deferred',created_at=?,updated_at=? WHERE id=?").run(at,at,id);
 }
 it('lists oldest first, omits dismissed and expired, and keeps history',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now);
  const {db,harness}=setup();
  owedSeed(db,'ans_new'); owedSeed(db,'ans_old',now-day); owedSeed(db,'ans_expired',now-3*day); owedSeed(db,'ans_dismissed');
  db.prepare("UPDATE items SET interim='Working',updated_at=? WHERE id='ans_old'").run(now-day);
  db.prepare("UPDATE items SET dismissed_at=? WHERE id='ans_dismissed'").run(now);
  expect(await harness.behavior.callRpc('owed',{threadId:'t'})).toEqual({items:[
   {id:'ans_old',question:'Question',createdAt:now-day,interim:true},
   {id:'ans_new',question:'Question',createdAt:now-1000,interim:false},
  ]});
  expect(db.prepare("SELECT status,dismissed_at FROM items WHERE id='ans_expired'").get()).toEqual({status:'deferred',dismissed_at:now});
  expect((await harness.behavior.callRpc('list',{view:'all',threadId:'t'}) as any).items).toHaveLength(4);
 });
 it('settles answered and dismissed, validates kind and invalidates lists and counts',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now);
  const {db,harness}=setup(); owedSeed(db,'ans_answer'); owedSeed(db,'ans_drop'); seed(db,'ans_wrong');
  await harness.behavior.callRpc('settleOwed',{id:'ans_answer',action:'answered'});
  expect(db.prepare("SELECT status,answered_at,answer_source FROM items WHERE id='ans_answer'").get()).toEqual({status:'answered',answered_at:now,answer_source:'user'});
  await harness.behavior.callRpc('settleOwed',{id:'ans_drop',action:'dismissed'});
  expect(db.prepare("SELECT dismissed_at FROM items WHERE id='ans_drop'").get()).toEqual({dismissed_at:now});
  await expect(harness.behavior.callRpc('settleOwed',{id:'ans_wrong',action:'answered'})).rejects.toThrow('not owed');
  // The agent's later report still resolves the question the owner settled by hand; deferring it again is refused.
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at,active_turn_id) VALUES ('t',0,0,'late') ON CONFLICT(thread_id) DO UPDATE SET active_turn_id='late'").run();
  await harness.behavior.callAgentTool('agent_hub_resolve',{id:'ans_answer'},{threadId:'t',projectId:'p'});
  expect(db.prepare("SELECT resolve_turn_id FROM items WHERE id='ans_answer'").get()).toEqual({resolve_turn_id:'late'});
  await expect(harness.behavior.callAgentTool('agent_hub_defer',{id:'ans_answer'},{threadId:'t',projectId:'p'})).rejects.toThrow('not found');
  expect(await harness.behavior.callRpc('owed',{threadId:'t'})).toEqual({items:[]});
  await vi.advanceTimersByTimeAsync(150);
  expect(JSON.stringify(harness.inspection.experimental_rpcInvalidations)).toContain(ITEMS_TAG);
  expect(JSON.stringify(harness.inspection.experimental_rpcInvalidations)).toContain(COUNTS_TAG);
 });
 it('expires at three days despite pins and reads; interim and status movement restart the clock',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now);
  const {db,harness}=setup();
  for (const id of ['ans_stale','ans_interim','ans_status']) owedSeed(db,id,now-3*day+1);
  await harness.behavior.callRpc('setPinned',{id:'ans_stale',pinned:true});
  db.prepare("UPDATE items SET failed_at=? WHERE id='ans_stale'").run(now);
  await harness.behavior.callRpc('markThreadRead',{threadId:'t'});
  expect(db.prepare("SELECT read_at FROM items WHERE id='ans_stale'").get()).toEqual({read_at:now});
  db.prepare("UPDATE items SET interim='New interim',interim_seq=10,updated_at=? WHERE id='ans_interim'").run(now);
  db.prepare("UPDATE items SET status='waiting',updated_at=? WHERE id='ans_status'").run(now);
  db.prepare("UPDATE items SET status='deferred',updated_at=? WHERE id='ans_status'").run(now);
  expect((await harness.behavior.callRpc('owed',{threadId:'t'}) as any).items).toHaveLength(3);
  vi.setSystemTime(now+1);
  expect((await harness.behavior.callRpc('owed',{threadId:'t'}) as any).items.map((r:any)=>r.id)).toEqual(['ans_interim','ans_status']);
 });
 it('agent list excludes dismissed and expires deferred items, retaining waiting and fresh items',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now);
  const {db,harness}=setup(); owedSeed(db,'ans_expired',now-3*day); owedSeed(db,'ans_fresh'); seed(db,'ans_waiting','mine'); seed(db,'ans_dismissed','mine');
  db.prepare("UPDATE items SET dismissed_at=? WHERE id='ans_dismissed'").run(now);
  const result=await harness.behavior.callAgentTool('agent_hub_list',{}, {threadId:'t'});
  expect(String(result)).toContain('ans_fresh'); expect(String(result)).toContain('ans_waiting');
  expect(String(result)).not.toContain('ans_expired'); expect(String(result)).not.toContain('ans_dismissed');
  expect(db.prepare("SELECT dismissed_at FROM items WHERE id='ans_expired'").get()).toEqual({dismissed_at:now});
 });
});

it('defaults deadlines once and lets an earlier owner reply win',async()=>{
 vi.useFakeTimers(); const {harness,db,send}=setup(), ask=(p:object)=>harness.behavior.callAgentTool('agent_hub_ask',p,{threadId:'t'});
 for(const deadlineMinutes of [4,10081,5.5]) await expect(ask({question:'Pick',options:['A'],recommended:'A',deadlineMinutes})).rejects.toThrow();
 await expect(ask({question:'Pick',deadlineMinutes:5})).rejects.toThrow();
 const id=await ask({question:'Pick',options:['A'],recommended:'A',deadlineMinutes:5});
 await vi.advanceTimersByTimeAsync(300000);
 expect(db.prepare('SELECT status,answer_source,answer FROM items WHERE id=?').get(id)).toEqual({status:'replied',answer_source:'agent',answer:'No answer by the deadline, so going with the default:\nA'});
 const owner=await ask({question:'Pick again',options:['B'],recommended:'B',deadlineMinutes:5}); await harness.behavior.callRpc('reply',{id:owner,text:'Mine'}); await vi.advanceTimersByTimeAsync(300000);
 expect(db.prepare('SELECT answer_source FROM items WHERE id=?').get(owner)).toEqual({answer_source:'user'});expect(send).toHaveBeenCalledTimes(2);
 const failed=await ask({question:'Setup',questions:[{question:'One',options:['A'],recommended:'A'},{question:'Two'}],deadlineMinutes:5}); send.mockRejectedValueOnce(new Error('offline'));
 await vi.advanceTimersByTimeAsync(300000); expect(db.prepare('SELECT status,deadline_at FROM items WHERE id=?').get(failed)).toEqual({status:'open',deadline_at:null});
 await vi.advanceTimersByTimeAsync(300000);expect(send).toHaveBeenCalledTimes(3);
});

it('records a queued deadline answer once and passes browser sends through the server SDK', async () => {
 vi.useFakeTimers();
 const {harness,db,send} = setup();
 send.mockResolvedValue({ok:true,delivery:'queued'});
 const draft = {threadId:'t',input:[{type:'text',text:'Question',mentions:[]}],mode:'draft',model:'example'};
 expect(await harness.behavior.callRpc('sendChat',draft)).toEqual({ok:true,delivery:'queued'});
 expect(send).toHaveBeenLastCalledWith({
  ...draft,mode:'queue-if-active',pluginSubmission:{pluginId:'agent-hub',data:{kind:'draft'}},
 });
 await expect(harness.behavior.callRpc('sendChat',{...draft,originPluginId:'another-plugin'})).rejects.toThrow();
 const id = await harness.behavior.callAgentTool('agent_hub_ask',{
  question:'Pick',options:['A'],recommended:'A',deadlineMinutes:5,
 },{threadId:'t'});
 await vi.advanceTimersByTimeAsync(600_000);
 expect(send).toHaveBeenCalledTimes(2);
 expect(db.prepare('SELECT status,deadline_at FROM items WHERE id=?').get(id)).toEqual({status:'replied',deadline_at:null});
});

it('returns the original dispatch refusal from the browser send RPC', async () => {
 const {harness,send} = setup();
 const request = {threadId:'t',input:[{type:'text',text:'Question'}],mode:'queue'};
 send.mockRejectedValueOnce(Object.assign(new Error('Thread was archived'),{status:409}));
 await expect(harness.behavior.callRpc('sendChat',request)).rejects.toThrow('Not sent: Thread was archived');
 send.mockResolvedValueOnce({ok:false} as never);
 await expect(harness.behavior.callRpc('sendChat',request)).rejects.toThrow('Not sent: bb refused the message');
});

it('restores composite deadlines after restart',async()=>{
 vi.useFakeTimers();const h=setup();
 const id=await h.harness.behavior.callAgentTool('agent_hub_ask',{question:'Setup',questions:[{question:'One',options:['A'],recommended:'A'},{question:'Two'}],deadlineMinutes:5},{threadId:'t'});
 const next=await h.harness.lifecycle.reload(plugin); cleanup.push(()=>next.harness.lifecycle.dispose());
 await vi.advanceTimersByTimeAsync(300000);
 expect((next.bb.storage.database().prepare('SELECT answer FROM items WHERE id=?').get(id) as any).answer).toContain('1. One — A\n2. Two — Your call (decide yourself)');
});

it('stores urgency and keeps low questions visible without a push',async()=>{
 const {harness,db}=setup();const id=await harness.behavior.callAgentTool('agent_hub_ask',{question:'Later?',urgency:'low'},{threadId:'t'});
 expect(db.prepare('SELECT urgency,notify_state FROM items WHERE id=?').get(id)).toEqual({urgency:'low',notify_state:0});
 expect((await harness.behavior.callRpc('list',{view:'for_me'}) as any).items[0].urgency).toBe('low');
 await expect(harness.behavior.callAgentTool('agent_hub_ask',{question:'?',urgency:'urgent'},{threadId:'t'})).rejects.toThrow();
});


it('replaces the question caught in the reply when a chat-question warning queued before the removal started the turn',async()=>{
 const {harness,db}=setup(), ask=(p:object)=>harness.behavior.callAgentTool('agent_hub_ask',p,{threadId:'t'}), open=()=>db.prepare("SELECT id,question,options,chat_asked FROM items WHERE kind='for_me' AND status='open' ORDER BY created_at").all();
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,chat_asked,notify_state,created_at,updated_at) VALUES ('ans_caught','for_me','t','open','Shall I continue?',5,1,1,1,1)").run();
 db.prepare("UPDATE threads_state SET active_turn_id='other' WHERE thread_id='t'").run();
 db.prepare("INSERT INTO turn_updates(thread_id,turn_id,kind,source_id,question) VALUES ('t','other','plugin','example','[example] Continue')").run();
 const unrelated=String(await ask({question:'Another topic?'})).split('\n')[0];expect(unrelated).not.toBe('ans_caught');db.prepare('DELETE FROM items WHERE id=?').run(unrelated);
 // Another Agent Hub message with the same tag is no warning: an ask in its turn leaves the caught question alone.
 db.prepare("UPDATE threads_state SET active_turn_id='notice' WHERE thread_id='t'").run();
 db.prepare("INSERT INTO turn_updates(thread_id,turn_id,kind,source_id,question) VALUES ('t','notice','plugin','agent-hub','[agent-hub] Some other notice.')").run();
 const tagged=String(await ask({question:'Tagged topic?'})).split('\n')[0];expect(tagged).not.toBe('ans_caught');db.prepare('DELETE FROM items WHERE id=?').run(tagged);
 db.prepare("UPDATE threads_state SET active_turn_id='warned' WHERE thread_id='t'").run();
 db.prepare("INSERT INTO turn_updates(thread_id,turn_id,kind,source_id,question) VALUES ('t','warned','plugin','agent-hub',?)").run('[agent-hub] Your last reply asks the owner a question in chat. Call `agent_hub_ask` now with that question, then end the turn without waiting; the answer arrives as a new message.');
 expect(String(await ask({question:'Continue?',options:['Yes','No']})).split('\n')[0]).toBe('ans_caught');
 expect(open()).toEqual([{id:'ans_caught',question:'Continue?',options:'["Yes","No"]',chat_asked:0}]);
 expect(db.prepare("SELECT asked FROM turn_updates WHERE turn_id='warned'").get()).toEqual({asked:1});
});

it('merges same-turn asks preserving choices, reasons, intro and limits',async()=>{
 const {harness,db}=setup(), ask=(p:object)=>harness.behavior.callAgentTool('agent_hub_ask',p,{threadId:'t'});
 await ask({question:'Earlier turn'});db.prepare("UPDATE threads_state SET active_turn_id='turn1' WHERE thread_id='t'").run();
 const id=await ask({question:'Pick',options:['A','B'],recommended:'A',reason:'Cheap',deadlineMinutes:10,urgency:'low'});
 const result=await ask({question:'Which?',options:['C','D'],multiSelect:true,recommended:'D',reason:'Fast',deadlineMinutes:5,urgency:'blocking'});expect(String(result).split('\n')[0]).toBe(id);
 const row=db.prepare('SELECT * FROM items WHERE id=?').get(id) as any,parts=JSON.parse(row.questions);
 expect(row).toMatchObject({options:null,recommend_reason:null,turn_id:'turn1',urgency:'blocking'});expect(row.deadline_at).toBeLessThan(Date.now()+301000);
 expect(parts[0].options[0].description).toBe('Recommended: Cheap');expect(parts[1]).toMatchObject({id:'q2',multiSelect:true});expect(parts[1].options[1].description).toBe('Recommended: Fast');expect(row.question).toBe('1. Pick\n2. Which?');
 await ask({question:'More',questions:Array.from({length:8},(_,i)=>({question:`Part ${i}`}))});expect(JSON.parse((db.prepare('SELECT questions FROM items WHERE id=?').get(id) as any).questions)).toHaveLength(10);
 const separate=await ask({question:'New intro',questions:[{question:'First',header:'One'},{question:'Second'}]});expect(separate).not.toBe(id);
 await ask({question:'Third'});expect((db.prepare('SELECT question FROM items WHERE id=?').get(separate) as any).question).toBe('New intro\n\n1. **One.** First\n2. Second\n3. Third');
 db.prepare("UPDATE items SET dismissed_at=1 WHERE id=?").run(separate);expect(String(await ask({question:'Separate'}))).not.toContain('Merged');
});

it('reminds blocking questions at the configured interval, at most three times',async()=>{
 vi.useFakeTimers();const {harness,db}=setup();await harness.behavior.callRpc('updatePreferences',{remindHours:1});
 const ask=(question:string,urgency='blocking')=>harness.behavior.callAgentTool('agent_hub_ask',{question,urgency},{threadId:'t'});
 const id=await ask('Waiting?');const normal=await ask('Normal?','normal');
 await vi.advanceTimersByTimeAsync(3600000);expect(db.prepare('SELECT reminders,reminded_at FROM items WHERE id=?').get(id)).toEqual({reminders:1,reminded_at:Date.now()});
 await vi.advanceTimersByTimeAsync(3*3600000);expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(id)).toEqual({reminders:3});expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(normal)).toEqual({reminders:0});
 const off=String(await ask('Off?')).split('\n')[0];await harness.behavior.callRpc('updatePreferences',{remindHours:0});await vi.advanceTimersByTimeAsync(4*3600000);expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(off)).toEqual({reminders:0});
 await harness.behavior.callRpc('setDismissed',{id:off,dismissed:true});await harness.behavior.callRpc('updatePreferences',{remindHours:1});await vi.advanceTimersByTimeAsync(3600000);expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(off)).toEqual({reminders:0});
});

it('restores reminder timing after restart and honors disabled saved settings',async()=>{
 vi.useFakeTimers();const h=setup();await h.harness.behavior.callRpc('updatePreferences',{remindHours:0});
 const id=await h.harness.behavior.callAgentTool('agent_hub_ask',{question:'Waiting?',urgency:'blocking'},{threadId:'t'});
 await vi.advanceTimersByTimeAsync(4*3600000);
 const next=await h.harness.lifecycle.reload(plugin);cleanup.push(()=>next.harness.lifecycle.dispose());await vi.advanceTimersByTimeAsync(1000);
 const db=next.bb.storage.database();expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(id)).toEqual({reminders:0});
 await next.harness.behavior.callRpc('updatePreferences',{remindHours:3});await vi.advanceTimersByTimeAsync(1000);expect(db.prepare('SELECT reminders FROM items WHERE id=?').get(id)).toEqual({reminders:1});
});

it('retains archived answers and saved messages in search and anchored history after retention',async()=>{
 vi.useFakeTimers(); vi.setSystemTime(1800000000000); const {harness,db}=setup();
 db.prepare("INSERT INTO archived_threads VALUES ('thr_example')").run();
 db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at) VALUES ('thr_example',30,1)").run();
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,answer,answer_seq,answered_at,read_at,created_at,updated_at) VALUES ('ans_old','mine','thr_example','answered','Old question',10,'Find the archived answer',20,1,1,1,1)").run();
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,read_at,created_at,updated_at) VALUES ('ans_saved','saved','thr_example','saved','Saved archive message',25,1,1,1)").run();
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,read_at,created_at,updated_at) VALUES ('ans_quiet','update','thr_example','answered','Quiet',1,1,1)").run();
 await vi.advanceTimersByTimeAsync(60001);
 expect(db.prepare("SELECT id FROM items WHERE id='ans_quiet'").get()).toBeUndefined();
 const search=await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',query:'archived answer'}) as any;
 expect(search.items).toMatchObject([{id:'ans_old',answer:'Find the archived answer',answerSeq:20}]);
 const jump=await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',order:'activity',anchor:20}) as any;
 expect(jump.items).toEqual(expect.arrayContaining([expect.objectContaining({id:'ans_old',answerSeq:20})]));
 const saved=await harness.behavior.callRpc('list',{view:'saved',query:'Saved archive'}) as any;
 expect(saved.items).toMatchObject([{id:'ans_saved',question:'Saved archive message',questionSeq:25}]);
});

it('jumps directly to a stored sequence and pages newer history only on demand', async () => {
  const {harness,db} = setup();
  for (let i=1;i<=120;i++) { seed(db,`ans_example_${i}`,'mine','thr_example'); db.prepare('UPDATE items SET created_at=?,updated_at=?,question_seq=? WHERE id=?').run(i,i,i,`ans_example_${i}`); }
  const page = await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',order:'activity',anchor:5,limit:3}) as any;
  expect(page.items.map((item:any)=>item.questionSeq)).toEqual([5,4,3]);
  expect(page.newerCursor).toBe('5|ans_example_5');
  const newer = await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',order:'activity',after:page.newerCursor,limit:3}) as any;
  expect(newer.items.map((item:any)=>item.questionSeq)).toEqual([8,7,6]);
  expect(newer.newerCursor).toBe('8|ans_example_8');
  expect(db.prepare('SELECT count(*) n FROM items WHERE read_at IS NOT NULL').get()).toEqual({n:0});
});

it('jumps from a message stored only under the reply to the item that holds it', async () => {
  const {harness,db} = setup();
  seed(db,'ans_example_a','update','thr_example'); db.prepare('UPDATE items SET created_at=1,answer_seq=10 WHERE id=?').run('ans_example_a');
  seed(db,'ans_example_b','update','thr_example'); db.prepare('UPDATE items SET created_at=2,answer_seq=30 WHERE id=?').run('ans_example_b');
  const page = await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',order:'activity',anchor:25,limit:3}) as any;
  expect(page.items[0].id).toBe('ans_example_b');
  expect((await harness.behavior.callRpc('list',{view:'all',threadId:'thr_example',order:'activity',anchor:31,limit:3}) as any).items).toEqual([]);
});

it('keeps Work Board rules out of Answers instructions',()=>{expect(INSTRUCTIONS).not.toMatch(/Work Board|work-board/);});

it('reads and writes scoped config through RPC and CLI',async()=>{
 const {harness}=setup();
 expect(await harness.behavior.callRpc('config.get',{key:'notify'})).toBe('asked');
 expect(await harness.behavior.callRpc('config.set',{key:'notify',value:'off'})).toBe('off');
 expect(await harness.behavior.callRpc('getPreferences',{})).toMatchObject({notify:'off'});
 expect(await harness.behavior.callRpc('config.get',{projectId:'proj_example'})).toEqual({channelCommands:['work-board question add']});
 expect(await harness.behavior.callRpc('config.set',{projectId:'proj_example',key:'channelCommands',value:'example-tracker ask,other ask'})).toEqual(['example-tracker ask','other ask']);
 expect((await harness.behavior.runCli(['config','set','remindHours','2','--json'])).stdout).toBe('2');
 expect((await harness.behavior.runCli(['config','get','remindHours','--json'])).stdout).toBe('2');
 expect((await harness.behavior.runCli(['config','set','channelCommands','["example-tracker ask"]','--project','proj_example','--json'])).stdout).toBe('["example-tracker ask"]');
 expect((await harness.behavior.runCli(['config','get','channelCommands','--project','proj_example','--json'])).stdout).toBe('["example-tracker ask"]');
 expect(await harness.behavior.callRpc('config.get',{})).toMatchObject({notify:'off',remindHours:2});
});
it.each([{key:'unknown',value:true},{key:'remindHours',value:-1},{key:'notify',value:'bad'},{key:'quietHours',value:'24:00-02:00'},{key:'channelCommands',projectId:'proj_example',value:'[""]'},{key:'channelCommands',projectId:'proj_example',value:[1]}])('rejects invalid granular setting %j',async input=>{
 const {harness}=setup(); await expect(harness.behavior.callRpc('config.set',input)).rejects.toThrow(/Unknown key|Too small|Invalid|expected|Expected/i);
});
it('lists valid keys for unknown keys in either scope',async()=>{
 const {harness}=setup();
 await expect(harness.behavior.callRpc('config.get',{key:'unknown'})).rejects.toThrow(/notify/);
 await expect(harness.behavior.callRpc('config.get',{projectId:'proj_example',key:'unknown'})).rejects.toThrow(/channelCommands/);
});

it('excludes archived and deleted threads from waiting, for_me, and counts while keeping history',async()=>{
 const {harness,db}=setup();
 const now=Date.now();
 const add=(id:string,threadId:string,kind:'mine'|'for_me',status:string,deleted=0)=>db.prepare('INSERT INTO items(id,kind,thread_id,status,question,thread_deleted,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id,kind,threadId,status,id,deleted,now,now);
 add('ans_wait_arch','thr_arch','mine','waiting');
 add('ans_ask_arch','thr_arch','for_me','open');
 add('ans_wait_del','thr_del','mine','waiting',1);
 add('ans_ask_del','thr_del','for_me','open',1);
 add('ans_wait_live','thr_live','mine','waiting');
 add('ans_ask_live','thr_live','for_me','open');
 await harness.behavior.emitThreadEvent('thread.archived',{thread:makeThreadResponse({id:'thr_arch'})});
 expect(await harness.behavior.callRpc('counts',{})).toMatchObject({waiting:1,forMe:1});
 expect((await harness.behavior.callRpc('list',{view:'waiting'}) as any).items.map((i:any)=>i.id)).toEqual(['ans_wait_live']);
 expect((await harness.behavior.callRpc('list',{view:'for_me'}) as any).items.map((i:any)=>i.id)).toEqual(['ans_ask_live']);
 expect((await harness.behavior.callRpc('list',{view:'all',threadId:'thr_arch'}) as any).items.map((i:any)=>i.id).sort()).toEqual(['ans_ask_arch','ans_wait_arch']);
 await harness.behavior.emitThreadEvent('thread.unarchived',{thread:makeThreadResponse({id:'thr_arch'})});
 expect(await harness.behavior.callRpc('counts',{})).toMatchObject({waiting:2,forMe:2});
 expect((await harness.behavior.callRpc('list',{view:'waiting'}) as any).items.map((i:any)=>i.id).sort()).toEqual(['ans_wait_arch','ans_wait_live']);
 expect((await harness.behavior.callRpc('list',{view:'for_me'}) as any).items.map((i:any)=>i.id).sort()).toEqual(['ans_ask_arch','ans_ask_live']);
});

describe('auto-merge queued thread-to-thread messages',()=>{
 const makeQueueRow=(id:string,text:string,extra:Record<string,unknown>={})=>({
  id,origin:null,originPluginId:null,initiator:'agent',senderThreadId:'thr_sender',threadId:'thr_target',
  content:[{type:'text',text,mentions:[]}],model:'model-a',reasoningLevel:'medium',permissionMode:'auto',serviceTier:'default',
  groupWithNext:false,sendAt:null,state:'queued',waitingOn:{kind:'thread-busy'},failureReason:null,payload:{kind:'inline'},
  systemNotice:null,editable:true,createdAt:100,updatedAt:100,...extra,
 });

 it('merges consecutive thread-to-thread rows on message.queued, logs, and skips when autoMergeQueue=false',async()=>{
  let rows=[makeQueueRow('q1','[bb message from thread:thr_sender]\n\nOne'),makeQueueRow('q2','[bb message from thread:thr_sender]\n\nTwo',{updatedAt:101})];
  const holds:string[]=[],releases:string[]=[];
  const {harness,bb}=setup();
  harness.sdk.stub('threads.queuedMessages.list',async()=>rows as any);
  harness.sdk.stub('threads.queuedMessages.experimental_holdForEdit',async({queuedMessageId}:any)=>{holds.push(queuedMessageId);return {leaseMs:60000};});
  harness.sdk.stub('threads.queuedMessages.experimental_releaseEditHold',async({queuedMessageId}:any)=>{releases.push(queuedMessageId);return {};});
  harness.sdk.stub('threads.queuedMessages.update',async({queuedMessageId,expectedUpdatedAt,input}:any)=>{const r=rows.find(x=>x.id===queuedMessageId)!;expect(expectedUpdatedAt).toBe(r.updatedAt);r.content=input;r.updatedAt++;return r as any;});
  harness.sdk.stub('threads.queuedMessages.delete',async({queuedMessageId}:any)=>{rows=rows.filter(x=>x.id!==queuedMessageId);return {};});
  const info=vi.spyOn(bb.log,'info');
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await vi.waitFor(()=>expect(rows).toHaveLength(1));
  expect(rows[0]!.content[0]!.text).toBe('[bb message from thread:thr_sender]\n\nOne\n\n---\n\n[bb message from thread:thr_sender]\n\nTwo');
  expect(holds).toEqual(['q1','q2']);
  expect(releases).toEqual(['q1','q2']);
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/^auto-merge thread=thr_target source=thread:thr_sender kept=q1 removed=q2 kind=thread-tell at=/));

  // Setting autoMergeQueue=false disables auto-merge.
  await harness.behavior.callRpc('config.set',{key:'autoMergeQueue',value:false});
  rows.push(makeQueueRow('q3','[bb message from thread:thr_sender]\n\nThree',{updatedAt:102}));
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await new Promise(r=>setTimeout(r,20));
  expect(rows).toHaveLength(2);
 });

 it('keeps both rows when 409 busy or concurrency-limit hold appears on re-read',async()=>{
  let rows=[makeQueueRow('q1','One'),makeQueueRow('q2','Two',{updatedAt:101})];
  let mode:'busy'|'concurrency'='busy';
  const del=vi.fn(async()=>({}));
  const {harness}=setup();
  harness.sdk.stub('threads.queuedMessages.list',async()=>{if(mode==='concurrency') rows[1]={...rows[1]!,state:'waiting',waitingOn:{kind:'plugin',pluginId:'concurrency-limit',reason:'8 of 8 running'} as any}; return rows as any;});
  harness.sdk.stub('threads.queuedMessages.experimental_holdForEdit',async()=>{if(mode==='busy') throw Object.assign(new Error('HTTP 409: already being sent'),{status:409}); return {leaseMs:60000};});
  harness.sdk.stub('threads.queuedMessages.experimental_releaseEditHold',async()=>({}));
  harness.sdk.stub('threads.queuedMessages.update',async()=>{throw new Error('should not update');});
  harness.sdk.stub('threads.queuedMessages.delete',del);
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await new Promise(r=>setTimeout(r,20));
  expect(rows).toHaveLength(2); expect(del).not.toHaveBeenCalled();

  mode='concurrency';
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await new Promise(r=>setTimeout(r,20));
  expect(rows).toHaveLength(2); expect(del).not.toHaveBeenCalled();
 });

 it('compensates failed delete only for recorded pairs and keeps legitimate identical messages',async()=>{
  let rows=[makeQueueRow('q1','Same'),makeQueueRow('q2','Same',{updatedAt:101})];
  let failDeletes=2;
  const {harness,bb}=setup();
  harness.sdk.stub('threads.queuedMessages.list',async()=>rows as any);
  harness.sdk.stub('threads.queuedMessages.experimental_holdForEdit',async()=>({leaseMs:60000}));
  harness.sdk.stub('threads.queuedMessages.experimental_releaseEditHold',async()=>({}));
  harness.sdk.stub('threads.queuedMessages.update',async({queuedMessageId,input}:any)=>{const r=rows.find(x=>x.id===queuedMessageId)!;r.content=input;r.updatedAt++;return r as any;});
  harness.sdk.stub('threads.queuedMessages.delete',async({queuedMessageId}:any)=>{if(failDeletes>0){failDeletes--;throw new Error('transient delete error');} rows=rows.filter(x=>x.id!==queuedMessageId);return {};});
  const warn=vi.spyOn(bb.log,'warn');
  // Pass 1: update succeeds, delete + 1 retry both fail -> warns with auto-merge-delete-failed and records pair.
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await vi.waitFor(()=>expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^auto-merge-delete-failed thread=thr_target kept=q1 removed=q2/)));
  expect(rows).toHaveLength(2);

  // Pass 2: next event triggers recorded cleanup of q2 without re-appending; legitimate identical q3 merges normally.
  rows.push(makeQueueRow('q3','Same',{updatedAt:102}));
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[2]});
  await vi.waitFor(()=>expect(rows.map(r=>r.id)).toEqual(['q1']));
  expect(rows[0]!.content[0]!.text).toBe('Same\n\n---\n\nSame\n\n---\n\nSame');
 });

 it('records pendingDeletes when post-update hold expires before delete',async()=>{
  let rows=[makeQueueRow('q1','A'),makeQueueRow('q2','B',{updatedAt:101})];
  let expireLater=true;
  const {harness,bb}=setup();
  harness.sdk.stub('threads.queuedMessages.list',async()=>rows as any);
  harness.sdk.stub('threads.queuedMessages.experimental_holdForEdit',async({queuedMessageId}:any)=>({leaseMs:expireLater && queuedMessageId==='q2' ? 10 : 60000}));
  harness.sdk.stub('threads.queuedMessages.experimental_releaseEditHold',async()=>({}));
  harness.sdk.stub('threads.queuedMessages.update',async({queuedMessageId,input}:any)=>{if(expireLater) await new Promise(r=>setTimeout(r,20)); const r=rows.find(x=>x.id===queuedMessageId)!;r.content=input;r.updatedAt++;return r as any;});
  harness.sdk.stub('threads.queuedMessages.delete',async({queuedMessageId}:any)=>{rows=rows.filter(x=>x.id!==queuedMessageId);return {};});
  const warn=vi.spyOn(bb.log,'warn');
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await vi.waitFor(()=>expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^auto-merge-delete-failed thread=thr_target kept=q1 removed=q2/)));
  expect(rows).toHaveLength(2);

  expireLater=false;
  await harness.behavior.emitThreadEvent('message.queued' as any,{entry:rows[1]});
  await vi.waitFor(()=>expect(rows).toHaveLength(1));
  expect(rows[0]!.content[0]!.text).toBe('A\n\n---\n\nB');
 });
});

it('asks inline-vis for a page with exactly the input preparePreview takes',async()=>{
 const {harness}=setup(), page={kind:'html',url:'/preview/page.html',content:'<b>hi</b>'};
 const call=vi.fn(async(_args:unknown)=>page);
 harness.sdk.stub('plugins.callRpc',call as any);
 expect(await harness.behavior.callRpc('inlinePreview',{threadId:'t',file:'page.html',source:'thread-storage'})).toEqual(page);
 expect(call.mock.calls.map(([args])=>args)).toEqual([{pluginId:'inline-vis',method:'preparePreview',input:{threadId:'t',file:'page.html',source:'thread-storage',embedAssets:false},outputSchema:expect.anything()}]);
});

it('lists the queued Slots requests with their machine and place, and nothing without Slots', async () => {
  const { harness } = setup();
  const request = (threadId: string) => ({ threadId, createdAt: 5 });
  harness.sdk.stub('plugins.callRpc', async () => ({ ok: true, data: { at: 9, localHostId: 'host_one', leaseHosts: { host_two: { name: 'Studio', pools: [] } }, pools: [
    { hostId: 'host_one', pool: 'heavy', capacity: 1, queue: [request('thr_a'), request('thr_b')] },
    { hostId: 'host_two', pool: 'heavy', queue: [request('thr_c')] },
    { hostId: 'host_one', pool: 'local-model', device: 'laptop', queue: [request('thr_d')] },
    { hostId: 'host_one', pool: 'service', queue: [request('thr_e')] },
  ] } }));
  expect(await harness.behavior.callRpc('slotQueue', {})).toMatchObject({ at: 9 });
  expect((await harness.behavior.callRpc('slotQueue', {}) as any).queued.map((r: any) => `${r.threadId} ${r.machine} ${r.place}`)).toEqual(['thr_a This Mac 1', 'thr_b This Mac 2', 'thr_c Studio 1', 'thr_d laptop 1']);
  harness.sdk.stub('plugins.callRpc', async () => { throw new Error('Plugin slots is not installed'); });
  expect(await harness.behavior.callRpc('slotQueue', {})).toEqual({ queued: [] });
});
describe('agent_hub_list',()=>{
 const now=1_800_000_000_000;
 const world=()=>{
  vi.spyOn(Date,'now').mockReturnValue(now);
  const host=setup();
  const add=host.db.prepare('INSERT INTO items(id,kind,thread_id,status,question,note,answer,answer_source,answered_at,owner_answer_queue_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const item=(id:string,kind:'mine'|'for_me',status:string,{thread='t',question='Question',note=null as string|null,created=now-5000}={})=>add.run(id,kind,thread,status,question,note,null,null,null,null,created,now);
  const answered=(id:string,queueId:string,{age=90_000,question='Proceed?',thread='t'}={})=>add.run(id,'for_me',thread,'replied',question,null,'Stored answer','user',now-age,queueId,now-100_000,now);
  const list=async(after?:string,threadId='t')=>String(await host.harness.behavior.callAgentTool('agent_hub_list',after ? {after} : {},{threadId}));
  const queue=(rows:unknown[])=>{const read=vi.fn(async()=>rows as any); host.harness.sdk.stub('threads.queuedMessages.list',read); return read;};
  return {...host,item,answered,list,queue};
 };
 const entry=(id:string,text:string,more:Parameters<typeof makeQueueEntry>[0]={})=>makeQueueEntry({id,threadId:'t',content:[{type:'text',text,mentions:[]}],waitingOn:{kind:'thread-busy'},...more});
 const moreOf=(text:string)=>[...text.matchAll(/^\d+ more: agent_hub_list \{"after":"([^"]+)"\}$/gm)].map(m=>m[1]!);
 afterEach(()=>{vi.restoreAllMocks();});

 it('keeps every section visible when one note is as long as the limit',async()=>{
  const {item,list}=world();
  item('ans_recent','mine','deferred',{note:'n'.repeat(2000),created:now-2000});
  item('ans_older','mine','waiting',{created:now-3000});
  item('ans_question','for_me','open',{created:now-1000});
  item('ans_foreign','mine','waiting',{thread:'other'});
  const out=await list();
  expect(out.length).toBeLessThanOrEqual(2000);
  for (const line of ['ans_recent deferred 2s','ans_older waiting 3s','Your open questions to the user:\nans_question open 1s']) expect(out).toContain(line);
  expect(out).not.toContain('ans_foreign');
  expect(moreOf(out)).toEqual([]);
 });

 it('reads on to the last row of each section with no gap or repeat, rows of one instant ordered by id',async()=>{
  const {item,answered,list,queue,db}=world();
  const pad=(n:number)=>String(n).padStart(2,'0');
  const messages=Array.from({length:45},(_,n)=>`ans_m${pad(n)}-1234-1234-1234-123456789012`), questions=Array.from({length:21},(_,n)=>`ans_q${pad(n)}-1234-1234-1234-123456789012`), replies=Array.from({length:23},(_,n)=>`ans_r${pad(n)}-1234-1234-1234-123456789012`);
  for (const id of messages) item(id,'mine','waiting',{question:'long question\nans_not_a_row '+'q'.repeat(3000),note:'n'.repeat(2000)});
  for (const id of questions) item(id,'for_me','open',{question:'w'.repeat(2000)});
  for (const id of replies) answered(id,'qmsg_'+id);
  queue(replies.map(id=>entry('qmsg_'+id,'r'.repeat(400))));
  const before=db.prepare('SELECT * FROM items ORDER BY id').all();
  const first=await list();
  expect(moreOf(first).map(c=>c.split(':')[0])).toEqual(['messages','questions','answers']);
  const seen:string[]=[]; let calls=0;
  const read=(out:string)=>{calls++; expect(out.length).toBeLessThanOrEqual(2000); seen.push(...out.split('\n').flatMap(line=>/^(ans_[\w-]+) /.exec(line)?.[1] ?? [])); return moreOf(out);};
  const pending=read(first);
  while (pending.length) pending.push(...read(await list(pending.shift())));
  expect([...seen].sort()).toEqual([...messages,...questions,...replies]);
  expect(seen.filter(id=>id.startsWith('ans_m'))).toEqual([...messages].reverse());
  expect(calls).toBeLessThan(20);
  expect(db.prepare('SELECT * FROM items ORDER BY id').all()).toEqual(before);
 });

 it('reaches the 21st message in one continuation and refuses a continuation from another chat',async()=>{
  const {item,list}=world();
  for (let n=0;n<21;n++) item(`ans_m${n}`,'mine','waiting',{question:'Check',created:now-1000*(n+1)});
  item('ans_other','mine','waiting',{thread:'other'});
  const first=await list();
  expect(first).not.toContain('ans_m20 ');
  expect(moreOf(first)).toEqual(['messages:ans_m19']);
  expect(await list('messages:ans_m19')).toBe('ans_m20 waiting 21s Check');
  expect(await list('messages:ans_m20')).toBe('No more rows; call agent_hub_list without arguments to start over.');
  await expect(list('messages:ans_other')).rejects.toThrow('after does not name a row of this thread');
  await expect(list('questions:ans_m1')).rejects.toThrow('after does not name a row of this thread');
  await expect(list('ans_m1')).rejects.toThrow('after must be copied exactly from a "more:" line');
 });

 it('shows the current queued text of a short reply after a minute, from that row only and with one read',async()=>{
  const {answered,list,queue,db,send}=world();
  const question='Proceed with the release?\n\n'+'Context. '.repeat(100);
  answered('ans_late','qmsg_late',{age:60_000,question});
  const quote=question.split('\n').map(line=>line ? '> '+line : '>').join('\n');
  const rows=[...Array.from({length:8},(_,n)=>entry('qmsg_'+n,'Unrelated '+n)),entry('qmsg_late','x',{content:[{type:'text',text:quote+'\n\nWait until Monday.',mentions:[]},{type:'text',text:'hidden note',mentions:[],visibility:'agent-only'}]}),entry('qmsg_late','Foreign text',{threadId:'other'})];
  const read=queue(rows);
  const out=await list();
  expect(out).toContain('Owner answered; delivery pending:\nans_late [queue ID: qmsg_late] Proceed with the release?');
  expect(out).toContain('\n  reply waiting for delivery: "Wait until Monday."');
  for (const hidden of ['Unrelated','hidden note','Foreign text','Stored answer','bb thread queue list']) expect(out).not.toContain(hidden);
  expect(read).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(db.prepare("SELECT status,owner_answer_queue_id AS link FROM items WHERE id='ans_late'").get()).toEqual({status:'replied',link:'qmsg_late'});
  queue([entry('qmsg_late','> Reworded quote\n\nWait.')]);
  expect(await list()).toContain('reply waiting for delivery: "> Reworded quote\\n\\nWait."');
  db.prepare("UPDATE items SET answered_at=? WHERE id='ans_late'").run(now-59_999);
  const early=await list();
  expect(early).toContain('ans_late [queue ID: qmsg_late]');
  expect(early).not.toContain('Wait.');
 });

 it.each([
  ['a long text',{},'r'.repeat(700),'too long',true],
  ['attachments',{content:[{type:'text',text:'See file',mentions:[]},{type:'localFile',path:'/tmp/a.txt',name:'a.txt'}]},'','it has attachments',true],
  ['a draft',{waitingOn:{kind:'plugin',pluginId:'agent-hub',reason:'Draft'}},'Secret','held as a draft or scheduled',false],
  ['a scheduled reply',{state:'scheduled',sendAt:now+3_600_000,waitingOn:null},'Secret','held as a draft or scheduled',false],
 ] as const)('does not show the text of %s',async(_name,more,text,why,readQueue)=>{
  const {answered,list,queue}=world(); answered('ans_a','qmsg_a'); queue([entry('qmsg_a',text,more as any)]);
  const out=await list();
  expect(out).toContain(`ans_a [queue ID: qmsg_a] Proceed?\n  reply text not shown: ${why}`);
  expect(out).not.toMatch(/Secret|See file|rrrr|Stored answer/);
  expect(out.includes('bb thread queue list t --json')).toBe(readQueue);
 });

 it('does not bind the text of one reply that answers several questions to any of them',async()=>{
  const {answered,list,queue}=world(); answered('ans_a','qmsg_pool'); answered('ans_b','qmsg_pool'); queue([entry('qmsg_pool','Both yes')]);
  const out=await list();
  for (const id of ['ans_a','ans_b']) expect(out).toContain(`${id} [queue ID: qmsg_pool] Proceed?\n  reply text not shown: one queued reply answers 2 questions`);
  expect(out).not.toContain('Both yes');
  expect(out).toContain('bb thread queue list t --json');
 });

 it('tells a row that left the queue from a queue it could not read, without any reply text',async()=>{
  const {answered,list,queue,harness}=world(); answered('ans_a','qmsg_a'); answered('ans_foreign','qmsg_f',{thread:'other'});
  queue([entry('qmsg_b','Someone else')]);
  expect(await list()).toBe('No pending questions.\n\nOwner answered; no longer in the queue (delivered or removed):\nans_a Proceed?');
  const unconfirmed='No pending questions.\n\nOwner answered; delivery unconfirmed:\nans_a Proceed?';
  harness.sdk.stub('threads.queuedMessages.list',async()=>{throw new Error('offline');});
  expect(await list()).toBe(unconfirmed);
  harness.sdk.stub('threads.queuedMessages.list',()=>new Promise<never>(()=>{}));
  expect(await list()).toBe(unconfirmed);
 });
});
