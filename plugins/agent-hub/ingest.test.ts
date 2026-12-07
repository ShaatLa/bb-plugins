import { afterEach, describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrations } from './schema';
import { applyEvents, asksOwner, cap, chatQuestion, failRequest, type Event } from './ingest';
const databases: Database.Database[] = [];
const setup = () => { const db = new Database(':memory:'); migrations.forEach(m => db.exec(m)); databases.push(db); return db; };
afterEach(() => databases.splice(0).forEach(db => db.close()));
export const req = (seq: number, id = 'r', extra: object = {}): Event => ({seq,type:'client/turn/requested',data:{initiator:'user',requestId:id,input:[{type:'text',text:'question'}],...extra}});
export const ev = (seq: number, type: string, turnId = 'x', data: object = {}): Event => ({seq,type,scope:{turnId},data});
const start = (seq = 2, turn = 'x') => ev(seq,'turn/started',turn);
const accept = (seq = 3, id = 'r', turn = 'x') => ev(seq,'turn/input/accepted',turn,{clientRequestId:id});
const message = (seq = 4, text = 'answer', turn = 'x', extra: object = {}) => ev(seq,'item/completed',turn,{item:{type:'agentMessage',text,...extra}});
const done = (seq = 5, status = 'completed', turn = 'x') => ev(seq,'turn/completed',turn,{status});
const rows = (db: Database.Database) => db.prepare('SELECT * FROM items ORDER BY question_seq').all() as any[];
const row = (db: Database.Database) => rows(db)[0];
it('the auto-defer removal migration gives questions the removed auto-defer held back their reply as the answer', () => {
 const db = new Database(':memory:'); databases.push(db); const at = migrations.findIndex(m => m.includes("wait_children IS NOT NULL AND interim IS NOT NULL")); migrations.slice(0,at).forEach(m => db.exec(m));
 const add = (id:string, extra:string) => db.prepare(`INSERT INTO items(id,kind,thread_id,status,question,interim,interim_seq,created_at,updated_at${extra ? ','+extra.split('=')[0] : ''}) VALUES (?,'mine','t','deferred','Q','Reply',4,1,5${extra ? ','+extra.split('=')[1] : ''})`).run(id);
 add('auto',"wait_children='[\"k\"]'"); add('agent','');
 db.exec(migrations[at]!);
 expect(db.prepare("SELECT id,status,answer,answer_seq,answer_source,interim,wait_children,read_at FROM items ORDER BY id").all()).toEqual([
  {id:'agent',status:'deferred',answer:null,answer_seq:null,answer_source:null,interim:'Reply',wait_children:null,read_at:null},
  {id:'auto',status:'answered',answer:'Reply',answer_seq:4,answer_source:'turn',interim:null,wait_children:null,read_at:5},
 ]);
});
describe('applyEvents', () => {
 it('keeps a user message that has only attachments', () => { const db=setup(); applyEvents(db,'t',[req(1,'r',{input:[{type:'localImage',path:'/photo.png'}]})],'project'); expect(row(db).question).toBe(''); expect(JSON.parse(row(db).attachments)).toEqual([{type:'localImage',path:'/photo.png'}]); });
 it('stores image and file input parts without changing question text', () => { const db=setup(); applyEvents(db,'t',[req(1,'r',{input:[{type:'text',text:'question'},{type:'localImage',path:'/photo.png',hostId:'h'},{type:'localFile',path:'/notes.pdf',name:'notes.pdf',mimeType:'application/pdf',sizeBytes:42}]})],'project'); expect(row(db).question).toBe('question'); expect(JSON.parse(row(db).attachments)).toEqual([{type:'localImage',path:'/photo.png',hostId:'h'},{type:'localFile',path:'/notes.pdf',name:'notes.pdf',mimeType:'application/pdf',sizeBytes:42}]); });
 it('reports only changes the UI shows: candidate text alone is not one', () => {const db=setup(); expect(applyEvents(db,'t',[req(1),start(),accept()])).toBe(true); expect(applyEvents(db,'t',[message()])).toBe(false); expect(applyEvents(db,'t',[done()])).toBe(true); expect(applyEvents(db,'t',[done()])).toBe(false);});
 it('pairs a plain question', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(),done()]); expect(row(db)).toMatchObject({status:'answered',answer:'answer',answer_seq:4,answer_source:'turn'});});
 it('persists candidates across page splits and reapplication is idempotent', () => {const db=setup(); const page=[req(1),start(),accept(),message()]; applyEvents(db,'t',page); applyEvents(db,'t',page); expect(row(db).status).toBe('waiting'); applyEvents(db,'t',[done()]); expect(rows(db)).toHaveLength(1); expect(row(db).answer_seq).toBe(4);});
 it.each([{initiator:'agent'},{initiator:'system'},{originPluginId:'slots'},{senderThreadId:'sender'},{input:[{type:'text',text:'  '}]},{input:[{type:'text',text:'/help',mentions:[{start:0,end:5,resource:{kind:'command'}}]}]}])('ignores non-questions %j', extra => {const db=setup(); applyEvents(db,'t',[req(1,'r',extra)]); expect(rows(db)).toHaveLength(0);});
 it('tracks the owner\'s words sent through Answers itself', () => {const db=setup(); applyEvents(db,'t',[req(1,'r',{originPluginId:'agent-hub'})]); expect(rows(db)).toHaveLength(1);});
 it('keeps a slash command with additional text', () => {const db=setup(); applyEvents(db,'t',[req(1,'r',{input:[{type:'text',text:'/help explain',mentions:[{start:0,end:5,resource:{kind:'command'}}]}]})]); expect(rows(db)).toHaveLength(1);});
 it('steers into an agent turn using only messages after the question', () => {const db=setup(); const mine=()=>rows(db).find(r=>r.kind==='mine'); applyEvents(db,'t',[start(1),message(2,'old'),req(3),accept(4),done(5)]); expect(mine().status).toBe('waiting'); applyEvents(db,'t',[start(6),accept(7),message(8,'new'),done(9)]); expect(mine().answer).toBe('new');});
 it('a steer the agent never saw (no tool result after it) is answered by the next turn, not by the reply already being written', () => {
  const db=setup(), mine=()=>rows(db).filter(r=>r.kind==='mine');
  const tool=(seq:number,turn='x')=>ev(seq,'item/completed',turn,{item:{type:'commandExecution'}});
  applyEvents(db,'t',[req(1,'a',{initiator:'system'}),start(2),accept(3,'a'),tool(4),req(5,'s'),accept(6,'s'),message(7,'report on the old work'),done(8)]);
  expect(mine()).toMatchObject([{status:'waiting',steer_seq:6}]);
  applyEvents(db,'t',[req(9,'n'),start(10,'y'),accept(11,'n','y'),message(12,'answers both','y'),done(13,'completed','y')]);
  expect(mine().map(r=>[r.status,r.answer])).toEqual([['answered','answers both'],['answered','answers both']]);
 });
 it('a steer followed by a tool result is seen and answered by the same turn', () => {
  const db=setup(), tool=(seq:number)=>ev(seq,'item/completed','x',{item:{type:'commandExecution'}});
  applyEvents(db,'t',[req(1,'a',{initiator:'system'}),start(2),accept(3,'a'),tool(4),req(5,'s'),accept(6,'s'),tool(7),message(8,'saw it'),done(9)]);
  expect(rows(db).find(r=>r.kind==='mine')).toMatchObject({status:'answered',answer:'saw it',steer_seq:null});
 });
 it('ignores nested starts, messages and completions', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(),ev(5,'turn/started','nested',{parentToolCallId:'tool'}),message(6,'nested','nested',{parentToolCallId:'tool'}),done(7,'completed','nested')]); expect(row(db).candidate).toBe('answer'); expect(db.prepare('SELECT active_turn_id FROM threads_state').get()).toEqual({active_turn_id:'x'}); applyEvents(db,'t',[done(8)]); expect(row(db).answer).toBe('answer');});
 it.each(['failed','interrupted'])('%s: failed keeps interim and waiting, a stopped message stays dismissed', status => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(),done(5,status)]); if (status === 'interrupted') { expect(row(db)).toMatchObject({status:'waiting',question_seq:1}); expect(row(db).dismissed_at).not.toBeNull(); return; } expect(row(db)).toMatchObject({status:'waiting',interim:'answer',interim_seq:4,answer:null,candidate:null,dismissed_at:null});});
 it('shares the final candidate for two accepted questions', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),req(4,'r2'),accept(5,'r2'),message(6,'final'),done(7)]); expect(rows(db).map(r=>r.answer)).toEqual(['final','final']);});
 it('maps chained system retries while preserving original request id', () => {const db=setup(); applyEvents(db,'t',[req(1,'a'),req(2,'b',{initiator:'system',retryOfRequestId:'a'}),req(3,'c',{initiator:'system',retryOfRequestId:'b'}),start(4),accept(5,'c'),message(6),done(7)]); expect(rows(db)).toHaveLength(1); expect(row(db)).toMatchObject({request_id:'a',answer:'answer'});});
 it('defers to interim then resolves in a later turn', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept()]); db.prepare("UPDATE items SET status='deferred'").run(); applyEvents(db,'t',[message(4,'later'),done()]); expect(row(db)).toMatchObject({status:'deferred',interim:'later',interim_seq:4}); applyEvents(db,'t',[start(6,'y')]); db.prepare("UPDATE items SET resolve_turn_id='y'").run(); applyEvents(db,'t',[message(7,'resolved','y'),done(8,'completed','y')]); expect(row(db)).toMatchObject({status:'answered',answer:'resolved',answer_seq:7,answer_source:'agent',resolve_turn_id:null});});
 it('a report resolving a question the owner already marked answered becomes its answer, not a separate update', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept()]); db.prepare("UPDATE items SET status='answered',answer_source='user'").run(); applyEvents(db,'t',[start(6,'y')]); db.prepare("UPDATE items SET resolve_turn_id='y'").run(); applyEvents(db,'t',[message(7,'report','y'),done(8,'completed','y')]); expect(row(db)).toMatchObject({status:'answered',answer:'report',answer_seq:7,answer_source:'agent'}); expect(db.prepare("SELECT count(*) AS n FROM items WHERE kind='update'").get()).toEqual({n:0});});
 it('clears interrupted and empty explicit resolutions', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept()]); db.prepare("UPDATE items SET resolve_turn_id='x',status='deferred'").run(); applyEvents(db,'t',[message(),done(5,'interrupted')]); expect(row(db)).toMatchObject({status:'deferred',resolve_turn_id:null,interim:'answer'}); applyEvents(db,'t',[start(6,'y')]); db.prepare("UPDATE items SET resolve_turn_id='y'").run(); applyEvents(db,'t',[done(7,'completed','y')]); expect(row(db)).toMatchObject({status:'deferred',resolve_turn_id:null});});
 it('ignores a boundary turn whose start precedes the backfill window', () => {const db=setup(); const desc=[done(9),message(8),accept(7),start(6),req(5),done(4,'completed','old'),message(3,'orphan','old'),accept(2,'missing','old')]; applyEvents(db,'t',desc.reverse()); expect(rows(db)).toHaveLength(1); expect(row(db).answer).toBe('answer'); expect(db.prepare('SELECT last_seq FROM threads_state').get()).toEqual({last_seq:9});});
 it('stores agent-spawned input as read history', () => {const db=setup(); applyEvents(db,'t',[req(1,'r',{source:'spawn'})],null,0,false); expect(rows(db)).toMatchObject([{read_at:0,question:'question'}]); expect(db.prepare('SELECT last_seq FROM threads_state').get()).toEqual({last_seq:1});});
 it('auto-reads a short note with a short reply, keeps questions and long reports unread', () => {
  const q = (text: string) => ({input:[{type:'text',text}]}), db = setup();
  applyEvents(db,'t',[req(1,'a',q('archive the sessions')),start(2,'x'),accept(3,'a','x'),message(4,'Archived','x'),done(5,'completed','x'),
   req(6,'b',q('ready?')),start(7,'y'),accept(8,'b','y'),message(9,'Yes','y'),done(10,'completed','y'),
   req(11,'c',q('go')),start(12,'z'),accept(13,'c','z'),message(14,'x'.repeat(200),'z'),done(15,'completed','z')]);
  expect(rows(db).map(r => r.read_at === null)).toEqual([false,true,true]);
 });
 it('an edit drops the edited message and what came after it, as bb deletes those events', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(),done(),req(6,'r2'),start(7,'y'),accept(8,'r2','y'),message(9,'second','y'),done(10,'completed','y'),{seq:12,type:'system/operation',data:{operation:'edit_message',metadata:{cutoffSequence:6,removedTurnId:'y'}}},req(13,'r3')]); expect(rows(db).map(r => r.question_seq)).toEqual([1,13]); expect(row(db)).toMatchObject({status:'answered',answer:'answer'});});
 it('hides a stopped message a reply pool quotes', () => {const db=setup(); applyEvents(db,'t',[req(1),start(),accept()]); const id=row(db).id; db.prepare("INSERT INTO pool_entries(id,thread_id,quote,item_id,created_at,updated_at) VALUES ('pool_a','t','q',?,1,1)").run(id); applyEvents(db,'t',[done(5,'interrupted')]); expect(row(db).dismissed_at).not.toBeNull();});
 it('caps text with the chat suffix', () => {expect(cap('x'.repeat(21000),20000)).toHaveLength(20000); expect(cap('x'.repeat(5000),4000)).toMatch(/… \(truncated, open in chat\)$/);});
});

describe('0.3 attention lifecycle',()=>{
 it.each([false,true])('stamps failures and answers using event time, live=%s',live=>{
  const db=setup();
  applyEvents(db,'t',[req(1),start(),accept(),{...done(4,'failed'),createdAt:123}],null,900,true,live);
  expect(row(db)).toMatchObject({failed_at:123,notify_state:Number(live),attempt_request_id:'r'});
  applyEvents(db,'t',[req(5,'b',{retryOfRequestId:'r'}),ev(6,'client/turn/rejected','x',{requestId:'b'})],null,901,true,live);
  expect(row(db).attempt_request_id).toBe('b');
  applyEvents(db,'t',[start(7,'y')],null,902,true,live);
  expect(applyEvents(db,'t',[accept(8,'b','y')],null,903,true,live)).toBe(true);
  expect(row(db).failed_at).toBeNull();
  expect(applyEvents(db,'t',[accept(9,'b','y')],null,903,true,live)).toBe(false);
  applyEvents(db,'t',[message(10,'Final answer?','y'),{...done(11,'completed','y'),createdAt:456}],null,904,true,live);
  expect(row(db)).toMatchObject({failed_at:null,answered_at:456,notify_state:Number(live)});
 });
 it('rejects original and retry requests before acceptance and keeps live rejection idempotent',()=>{
  const db=setup();
  applyEvents(db,'t',[req(1),ev(2,'client/turn/rejected','x',{requestId:'r'})],null,10,true,true);
  expect(row(db)).toMatchObject({failed_at:10,attempt_request_id:'r'});
  applyEvents(db,'t',[req(3,'b',{retryOfRequestId:'r'}),ev(4,'client/turn/rejected','x',{requestId:'b'})],null,20,true,true);
  expect(row(db).attempt_request_id).toBe('b');
 });
 it('records one failed attempt once when the live hook and the persisted rejection both arrive',()=>{
  const db=setup(); applyEvents(db,'t',[req(1)],null,5,true,true);
  expect(failRequest(db,'t','r',10,true,true)).toBe(1);
  db.prepare('UPDATE items SET notify_state=0').run();
  applyEvents(db,'t',[ev(2,'client/turn/rejected','x',{requestId:'r'})],null,20,true,true);
  expect(row(db)).toMatchObject({failed_at:10,notify_state:0});
 });
 it.each(["Делегировал задачу","Отпишусь позже","I'll get back","waiting for the sub-agent"])('flags interim text %s',text=>{
  const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(4,text),done()]);
  expect(row(db).likely_interim).toBe(1);
 });
 it('records a failed resolution and honors a later agent resolution',()=>{
  const db=setup(); applyEvents(db,'t',[req(1),start(),accept()]);
  db.prepare("UPDATE items SET status='deferred',resolve_turn_id='y'").run();
  applyEvents(db,'t',[start(4,'y'),message(5,'waiting for the child','y'),done(6,'failed','y')]);
  expect(row(db)).toMatchObject({status:'deferred',failed_at:0,resolve_turn_id:null});
  db.prepare("UPDATE items SET resolve_turn_id='z'").run();
  applyEvents(db,'t',[start(7,'z'),message(8,'waiting for the child','z'),done(9,'completed','z')]);
  expect(row(db)).toMatchObject({answer_source:'agent',likely_interim:0});
 });
});

describe('updates',()=>{
 const updates=(db:Database.Database)=>db.prepare("SELECT * FROM items WHERE kind='update'").all() as any[];
 const count=(db:Database.Database,table:string)=>(db.prepare(`SELECT count(*) n FROM ${table}`).get() as {n:number}).n;
 const text=(t:string)=>[{type:'text',text:t}];
 const system={initiator:'system',input:text('[bb system] @thread:thr_child-1 completed: done')};
 const wake={input:text('[example-watcher] changed')};
 it.each([
  [system,'system','thr_child-1'],
  [{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] hi')},'agent','thr_s'],
  [{originPluginId:'delivery-dashboard',input:text('**CI Dashboard** Deploy')},'plugin','delivery-dashboard'],
  [{input:text('[merge-queue watcher] Merge queue changed: empty')},'other','merge-queue watcher'],
 ] as const)('records the final message of a %j turn',(extra,kind,source)=>{
  const db=setup(); applyEvents(db,'t',[req(1,'r',extra),start(),accept(),message(4,'first'),ev(5,'item/completed','x',{item:{type:'commandExecution'}}),message(6,'report'),{...done(7),createdAt:77}],'p',100,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({status:'answered',question:extra.input[0].text,answer:'report',answer_seq:6,answer_source:'turn',answered_at:77,created_at:kind==='other' ? 77 : 100,read_at:77,asks:0,notify_state:0,trigger_kind:kind,trigger_source:source,project_id:'p'})]);
  expect([count(db,'request_triggers'),count(db,'turn_updates')]).toEqual([0,0]);
 });
 describe('messages written in a row',()=>{
  const step=(seq:number,type='commandExecution')=>ev(seq,'item/completed','x',{item:{type}});
  const long='Full answer. '.repeat(40), mine=(db:Database.Database)=>rows(db).filter(r=>r.kind==='mine');
  it('is one reply: a long answer followed by a short message with no step between keeps both, the last message\'s seq',()=>{
   const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),step(4),message(5,long),message(6,'And one more thing.'),done(7)],'p',100,true,true);
   expect(mine(db)[0]).toMatchObject({status:'answered',answer:`${long}\n\nAnd one more thing.`,answer_seq:6});
  });
  it('is one reply when a provider splits it in parts, and also for a turn that answers no message of the owner',()=>{
   const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(4,'Part 1'),message(5,'Part 2'),message(6,'Part 3'),done(7)]);
   expect(mine(db)[0]).toMatchObject({answer:'Part 1\n\nPart 2\n\nPart 3',answer_seq:6});
   const wake=setup(); applyEvents(wake,'t',[req(1,'r',{initiator:'system',input:text('[bb system] @thread:thr_child-1 completed: done')}),start(),accept(),message(4,'Part 1'),message(5,'Part 2'),done(6)],'p',100,true,true);
   expect(updates(wake)[0]).toMatchObject({answer:'Part 1\n\nPart 2',answer_seq:5});
  });
  it('folds a message followed by a tool step or reasoning into the log: only the last run is the reply',()=>{
   const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(4,'Looking.'),step(5),message(6,'Found it.'),message(7,'Done.'),done(8)]);
   expect(mine(db)[0]).toMatchObject({answer:'Found it.\n\nDone.',answer_seq:7});
   const reasoning=setup(); applyEvents(reasoning,'t',[req(1),start(),accept(),message(4,'First.'),step(5,'reasoning'),message(6,'Second.'),done(7)]);
   expect(mine(reasoning)[0]).toMatchObject({answer:'Second.',answer_seq:6});
  });
  it('does not join a message that starts a new item for another owner message',()=>{
   const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(4,'Reply to the first.'),req(5,'s'),accept(6,'s'),step(7),message(8,'Reply to both.'),done(9)]);
   expect(mine(db).map(r=>r.answer)).toEqual(['Reply to both.','Reply to both.']);
  });
 });
 it('shows another thread\'s or a plugin\'s message that joins a turn already under way, read, while the owner\'s message keeps the reply',()=>{
  const db=setup(); const tool=(seq:number)=>ev(seq,'item/completed','x',{item:{type:'commandExecution',command:'ls'}});
  applyEvents(db,'t',[req(1),start(),accept(),tool(4),req(5,'s',{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] steer')}),accept(6,'s'),req(7,'q',{originPluginId:'example-plugin',input:text('notice')}),accept(8,'q'),message(9),done(10)],'p',100,true,true);
  expect(updates(db)).toEqual(expect.arrayContaining([expect.objectContaining({status:'answered',question:'[bb message from thread:thr_s] steer',answer:null,trigger_kind:'agent',trigger_source:'thr_s',read_at:100,turn_id:'x'}),expect.objectContaining({status:'answered',question:'notice',trigger_kind:'plugin',trigger_source:'example-plugin',read_at:100})]));
  expect(updates(db)).toHaveLength(2);
  expect(rows(db).find(r=>r.kind==='mine')).toMatchObject({status:'answered',answer:'answer'});
 });
 it('tells the open chat at once about another thread\'s message that joins a running turn',()=>{
  const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),ev(4,'item/completed','x',{item:{type:'commandExecution',command:'ls'}})],'p',100,true,true);
  expect(applyEvents(db,'t',[req(5,'s',{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] hold')}),accept(6,'s')],'p',100,true,true)).toBe(true);
 });
 it('gives a steer\'s reply to the steer when the owner\'s full answer came before it and little work followed',()=>{
  const db=setup(), long='Full answer. '.repeat(40); const tool=(seq:number)=>ev(seq,'item/completed','x',{item:{type:'commandExecution',command:'ls'}});
  applyEvents(db,'t',[req(1),start(),accept(),tool(4),req(5,'s',{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] released')}),accept(6,'s'),message(7,long),tool(8),message(9,'steer reply'),done(10)],'p',100,true,true);
  expect(rows(db).find(r=>r.kind==='mine')).toMatchObject({status:'answered',answer:long,answer_seq:7});
  expect(updates(db)).toEqual([expect.objectContaining({trigger_kind:'agent',answer:'steer reply',read_at:100,turn_id:'x'})]);
 });
 it('keeps the turn\'s last message as the owner\'s answer when only a progress note came before the steer, or much work followed',()=>{
  const tool=(seq:number)=>ev(seq,'item/completed','x',{item:{type:'commandExecution',command:'ls'}}), steer=[req(5,'s',{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] addendum')}),accept(6,'s')];
  const note=setup(); applyEvents(note,'t',[req(1),start(),accept(),tool(4),...steer,message(7,'Reading the tests first.'),tool(8),message(9,'Final report'),done(10)],'p',100,true,true);
  expect(rows(note).find(r=>r.kind==='mine')).toMatchObject({answer:'Final report'}); expect(updates(note)[0]).toMatchObject({answer:null});
  const busy=setup(); applyEvents(busy,'t',[req(1),start(),accept(),tool(4),...steer,message(7,'Long status. '.repeat(40)),tool(8),tool(9),tool(10),tool(11),message(12,'Final report'),done(13)],'p',100,true,true);
  expect(rows(busy).find(r=>r.kind==='mine')).toMatchObject({answer:'Final report'}); expect(updates(busy)[0]).toMatchObject({answer:null});
 });
 it('gives the owner the reply written only after a steer was seen, as it answers both',()=>{
  const db=setup(); const tool=(seq:number)=>ev(seq,'item/completed','x',{item:{type:'commandExecution',command:'ls'}});
  applyEvents(db,'t',[req(1),start(),accept(),tool(4),req(5,'s',{originPluginId:'example-plugin',input:text('[bb message from plugin:example-plugin] notice')}),accept(6,'s'),tool(7),message(8,'both answered'),done(9)],'p',100,true,true);
  expect(rows(db).find(r=>r.kind==='mine')).toMatchObject({status:'answered',answer:'both answered'});
  expect(updates(db)).toEqual([expect.objectContaining({trigger_kind:'plugin',answer:null})]);
 });
 it('shows another thread\'s message when the turn takes it, and keeps it when the turn stops without a reply',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'r',{initiator:'agent',senderThreadId:'thr_s',input:text('[bb message from thread:thr_s] hi')}),start(),accept()],'p',100,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({status:'waiting',question:'[bb message from thread:thr_s] hi',answer:null,trigger_kind:'agent',trigger_source:'thr_s',created_at:100,read_at:100})]);
  applyEvents(db,'t',[message(4,'half'),done(5,'interrupted')],'p',200,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({status:'answered',answer:null,read_at:100})]);
 });
 it('shows a child\'s completion when the turn takes it, before the reply',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'r',system),start(),accept()],'p',100,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({status:'waiting',answer:null,trigger_kind:'system',trigger_source:'thr_child-1',read_at:100})]);
  applyEvents(db,'t',[message(4,'report'),done(5)],'p',200,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({status:'answered',answer:'report'})]);
 });
 it('turns the final message of a turn the agent marked with agent_hub_report into an unread, pushed report',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'r',system),start(),accept(),message(4,'Task done.')],'p',100,true,true);
  db.prepare('UPDATE turn_updates SET report=1').run();
  applyEvents(db,'t',[done(5)],'p',100,true,true);
  expect(updates(db)).toEqual([expect.objectContaining({answer:'Task done.',asks:1,read_at:null,notify_state:1})]);
 });
 it('marks an update that asks the owner, and pushes only that one when live',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'a',system),start(2,'x'),accept(3,'a','x'),message(4,'Merge it now?','x'),done(5,'completed','x'),req(6,'b',system),start(7,'y'),accept(8,'b','y'),message(9,'Merged.','y'),done(10,'completed','y')],'p',100,true,true);
  expect(updates(db).map(u=>[u.answer,u.asks,u.notify_state])).toEqual([['Merge it now?',1,1],['Merged.',0,0]]); expect(updates(db).map(u=>u.read_at===null)).toEqual([true,false]);
  const replay=setup(); applyEvents(replay,'t',[req(1,'a',system),start(2,'x'),accept(3,'a','x'),message(4,'Merge it now?','x'),done(5,'completed','x')]);
  expect(updates(replay).map(u=>[u.asks,u.notify_state])).toEqual([[1,0]]);
 });
 it('still counts owner messages that open with a task link or a checkbox as questions',()=>{
  for (const t of ['[EXA-12](/plugins/work-board/work-board/task/EXA-12) ok?','[x] done','[]']) {const db=setup(); applyEvents(db,'t',[req(1,'r',{input:text(t)})]); expect(rows(db).map(r=>r.kind)).toEqual(['mine']);}
 });
 it('keeps the trigger across a retry, falls back to other, and pushes only live events',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'a',{initiator:'agent',senderThreadId:'thr_s'}),req(2,'b',{initiator:'system',retryOfRequestId:'a'}),start(3),accept(4,'b'),message(5),done(6),start(7,'y'),message(8,'no trigger seen','y'),done(9,'completed','y')]);
  expect(updates(db).map(u=>[u.trigger_kind,u.trigger_source,u.notify_state])).toEqual([['agent','thr_s',0],['other',null,0]]);
 });
 it('adds nothing when the turn answered the owner: own question, steer-in, agent_hub_resolve',()=>{
  const db=setup();
  applyEvents(db,'t',[req(1),start(),accept(),message(),done()]);
  applyEvents(db,'t',[req(6,'s',wake),start(7,'y'),accept(8,'s','y'),req(9,'o'),accept(10,'o','y'),message(11,'steered','y'),done(12,'completed','y')]);
  applyEvents(db,'t',[req(13,'d'),start(14,'z'),accept(15,'d','z'),done(16,'completed','z')]); db.prepare("UPDATE items SET status='deferred' WHERE request_id='d'").run();
  applyEvents(db,'t',[req(17,'s2',wake),start(18,'w'),accept(19,'s2','w')]); db.prepare("UPDATE items SET resolve_turn_id='w' WHERE request_id='d'").run();
  applyEvents(db,'t',[message(20,'resolved','w'),done(21,'completed','w')]);
  expect(updates(db)).toHaveLength(0); expect(rows(db).map(r=>r.answer)).toEqual(['answer','steered','resolved']);
 });
 it.each(['failed','interrupted'])('adds nothing for a %s turn and cleans its bookkeeping',status=>{
  const db=setup(); applyEvents(db,'t',[req(1,'s',wake),start(),accept(3,'s'),message(),done(5,status)]);
  expect(updates(db)).toHaveLength(0); expect(count(db,'turn_updates')).toBe(0);
 });
 it('leaves the reply to the owner\'s own message in a sub-thread unread, and the reply to its spawn brief read',()=>{
  const db=setup(); applyEvents(db,'u',[req(1,'r',{source:'spawn'}),start(),accept(),message(),done(),req(6,'r2',{input:[{type:'text',text:'Is the check green?'}]}),start(7,'y'),accept(8,'r2','y'),message(9,'Yes, it is green','y'),done(10,'completed','y')],null,0,false);
  expect(rows(db).map(r => [r.kind,r.read_at === null])).toEqual([['mine',false],['mine',true]]);
 });
 it('keeps the agent\'s message after the owner\'s quoted answer to its question read in a sub-thread',()=>{
  const db=setup(); db.prepare("INSERT INTO items(id,kind,thread_id,status,question,created_at,updated_at) VALUES ('q','for_me','u','replied','May I rebase EXA-1?\nIt needs your permission.',1,1)").run();
  const say=(seq:number,id:string,text:string)=>[req(seq,id,{input:[{type:'text',text}]}),start(seq+1,id),accept(seq+2,id,id),message(seq+3,'Done',id),done(seq+4,'completed',id)];
  applyEvents(db,'u',[...say(1,'a','> May I rebase EXA-1?\n> It needs your permission.\n\nYes'),...say(6,'b','> Done\n\nWhy?'),...say(11,'c','> May I\n\nWhy?')],null,0,false);
  expect(rows(db).filter(r => r.kind==='mine').map(r => r.read_at === null)).toEqual([false,true,false]); // answer, a quote of a non-question, a partial quote of the question
 });
 it('keeps a sub-thread final message read and ignores empty final messages',()=>{
  const db=setup(); applyEvents(db,'t',[req(1,'s',wake),start(),accept(3,'s'),done(4)]);
  applyEvents(db,'u',[req(1,'s',wake),start(),accept(3,'s'),message(),done()],null,0,false);
  expect(updates(db)).toMatchObject([{thread_id:'u',read_at:0}]); expect([count(db,'request_triggers'),count(db,'turn_updates')]).toEqual([0,0]);
 });
 it('is idempotent on re-ingest, also from a reset cursor',()=>{
  const db=setup(), page=[req(1,'s',system),start(),accept(3,'s'),message(),done()];
  expect(applyEvents(db,'t',page)).toBe(true); expect(applyEvents(db,'t',page)).toBe(false);
  db.prepare('UPDATE threads_state SET last_seq=0').run(); applyEvents(db,'t',page);
  expect(updates(db)).toHaveLength(1);
 });
});

describe('asksOwner',()=>{
 it.each([
  ['Should I merge it?',true],['Мержить? Жду ответа.',true],['Готово. Мержить?',true],['Ship it (or wait?)',true],['**Merge now?**',true],['Ready?\n\nDetails below.',true],['Готово？',true],
  ['Done. See https://ci.example/run?id=4 for logs.',false],['Opened [the run](https://x.dev/r?id=1).',false],['Ran `git status?` fine.',false],
  ['Logs:\n```\nok? yes\n```\nAll green.',false],['> Can you merge?\n\nMerged as asked.',false],['Use ?query=1 in the URL.',false],['Готово, всё смёржено.',false],
  ['EXA-2 готова к вашей проверке. Пример собран.',true],['EXA-3 снова у вас.',true],['Ваших решений ждут две карточки: EXA-2 и EXA-3.',true],['Вашего ответа ждёт EXA-4.',true],['Ваше подтверждение нужно для EXA-5.',true],['Ваши правки ждут ревью у читателя.',false],['Исполнителем карточки поставил вас.',true],['PR is ready for your review.',true],
  ['Для публикации примера нужна ваша команда «опубликовать пример».',true],['Макет проверяют. Когда проверка закончится, нужна ваша команда «показать пример».',false],['**После проверки нужна ваша команда «показать пример».**',false],['Ready for your review once CI passes.',false],['EXA-1 is back to you: CI is green.',true],['We need your go-ahead to publish the example.',true],['Awaiting your approval on EXA-1.',true],['I assigned it to you.',true],['Merging is your call.',true],['When both approve, I need your command to merge.',false],
  ['Потом EXA-2 придёт к вам с вопросом о проверке. Пока пример готовится.',false],['Вашу приёмку EXA-3 я сверил по учебной карточке.',false],
  ['Skipped the reminder. Awaiting your approval in Agent Hub.',false],['Skipped the reminder. Awaiting your approval.',true],
  ['Still waiting for your answer in Agent Hub?',false],['Still waiting in Agent Hub? Should I merge it?',true],
  ['Status line on the card? Ready for your review.',true],
 ] as const)('%j → %s',(text,expected)=>expect(asksOwner(text)).toBe(expected));
 it('keeps asks=1 when the agent explicitly reported a turn update despite CHANNEL_RE text',()=>{
  const db=setup();
  db.prepare("INSERT INTO turn_updates(thread_id,turn_id,answer,answer_seq,report) VALUES ('t','x','Awaiting your approval in Agent Hub.',4,1)").run();
  applyEvents(db,'t',[req(1,'r',{originPluginId:'example-plugin',input:[{type:'text',text:'Notice'}]}),start(),accept(),message(4,'Awaiting your approval in Agent Hub.'),done(5)],'p',100,true,true);
  expect(db.prepare("SELECT asks FROM items WHERE kind='update'").all()).toEqual([{asks:1}]);
 });
});

describe('questions asked in chat', () => {
 it.each([
  ['Готово, PR открыт. Хотите?', 'Готово, PR открыт. Хотите?'],
  ['Пример собран. Поэтому вопрос: добавить синюю рамку вокруг учебного макета? Рекомендую «да».', 'Поэтому вопрос: добавить синюю рамку вокруг учебного макета?'],
  ['В учебнике есть вопрос «какой цвет выбрать?» после примера.', null],
  ['**Вопрос на карточке:** какой цвет выбрать для учебного макета?', null],
  ['Вопрос к вам в Answers: удалить ветку?', null],
  ['Смотри `curl x?y` и https://example.com/a?b=1 — всё работает.', null],
  ['```\nwhy?\n```\nDone.', null],
  ['> Открыть ли EXA-4 сейчас?\n\nПример открыт.', null],
  ['| 10:00 | 10:01 | Открыть ли EXA-4 сейчас? |\n\nТаблица примера заполнена.', null],
  ['Всё готово.', null],
 ])('%j → %j', (text, expected) => expect(chatQuestion(text)).toBe(expected));
 const tool = (seq: number, item: object) => ev(seq,'item/completed','x',{item:{id:'i'+seq,...item}});
 const filed = (db: Database.Database) => db.prepare("SELECT kind,status,question,question_seq,chat_asked,notify_state FROM items WHERE kind='for_me'").all();
 it('files a question the reply asks as text in Questions, pushed like any other', () => {
  const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),message(4,'Сделал. Мержить сейчас?'),done(5)],'p',100,true,true);
  expect(filed(db)).toEqual([{kind:'for_me',status:'open',question:'Сделал. Мержить сейчас?',question_seq:4,chat_asked:1,notify_state:1}]);
 });
 it.each([
  ['agent_hub_ask', {type:'mcpToolCall',server:'bb',tool:'agent_hub_ask'}],
  ['a Work Board card question', {type:'commandExecution',command:'bb work-board question add EXA-1 --kind decision "Мержить?"'}],
 ])('files nothing when the turn asked through %s', (_, item) => {
  const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),tool(4,item),message(5,'Спросил. Мержить сейчас?'),done(6)],'p',100,true,true);
  expect(filed(db)).toEqual([]);
 });
});

it('keeps the typed failure reason and marks interrupted deferred questions as no longer owed', () => {
 const db=setup(); applyEvents(db,'t',[req(1),start(),accept(),ev(4,'turn/completed','x',{status:'failed',error:{message:'Provider unavailable'}})]);
 expect(row(db).failure_reason).toBe('Provider unavailable');
 db.prepare("UPDATE items SET status='deferred'").run();
 applyEvents(db,'t',[ev(5,'turn/completed','x',{status:'interrupted'})]);
 expect(row(db).interrupted_at).not.toBeNull(); expect(row(db).dismissed_at).not.toBeNull(); expect(row(db).failed_at).toBeNull();
});

it('fails a read incoming item using the last top-level provider error', () => {
 const db=setup();
 applyEvents(db,'t',[req(1,'r',{initiator:'system'}),start(),accept(),
  ev(4,'provider/error','x',{message:'Request rejected (429)',errorInfo:{category:'rate-limit'}}),
  ev(5,'provider/error','x',{message:'Nested error',parentToolCallId:'tool'}),
 ],null,10,true,true);
 applyEvents(db,'t',[done(6,'failed')],null,12,true,true);
 expect(row(db)).toMatchObject({
  kind:'update',status:'answered',failed_at:12,read_at:10,notify_state:0,
  failure_title:'Provider rate limit reached',failure_reason:'Request rejected (429)',
 });
});

describe('failure display of a provider error with detail', () => {
 const fail = (error: Record<string, unknown>) => {
  const db=setup();
  applyEvents(db,'t',[req(1,'r',{initiator:'system'}),start(),accept(),ev(4,'provider/error','x',error),done(5,'failed')],null,12,true,true);
  return row(db);
 };
 it('shows only the detail when the title already says the message', () => {
  expect(fail({message:'Provider error',detail:'API Error: Request rejected (429) example',errorInfo:{category:'rate-limit'}}))
   .toMatchObject({failure_title:'Provider rate limit reached',failure_reason:'API Error: Request rejected (429) example'});
 });
 it('keeps a long uncategorized message with its detail under a generic title', () => {
  const message = 'Example provider failure: '.padEnd(100,'x');
  expect(fail({message,detail:'Example detail'})).toMatchObject({failure_title:'Provider error',failure_reason:`${message}\nExample detail`});
 });
 it('keeps the other lines of a reconnect message', () => {
  expect(fail({message:'Reconnecting... 1/3\nWaiting before retry',detail:'Example detail'}))
   .toMatchObject({failure_title:'Reconnecting... 1/3',failure_reason:'Reconnecting... 1/3\nWaiting before retry\nExample detail'});
 });
});

it('fails the owner message resolved by the failed turn and preserves a resolve from a different turn', () => {
 const db=setup();
 applyEvents(db,'t',[req(1),start(),accept(),message()]);
 db.prepare("UPDATE items SET resolve_turn_id='x'").run();
 db.prepare("INSERT INTO items(id,kind,thread_id,status,question,turn_id,resolve_turn_id,created_at,updated_at) VALUES ('ans_other','mine','t','waiting','Other','x','y',1,1)").run();
 applyEvents(db,'t',[ev(5,'turn/completed','x',{status:'failed',error:{message:'Blocked'}})],null,20);
 expect(db.prepare("SELECT failure_reason,failed_at,resolve_turn_id FROM items WHERE id<>'ans_other'").get()).toEqual({failure_reason:'Blocked',failed_at:20,resolve_turn_id:null});
 expect(db.prepare("SELECT failed_at,resolve_turn_id FROM items WHERE id='ans_other'").get()).toEqual({failed_at:null,resolve_turn_id:'y'});
});

it('shows a visible answer without creating an incoming caption for agent-only retry input', () => {
 const db=setup();
 applyEvents(db,'t',[req(1,'r',{initiator:'system',input:[{type:'text',text:'Please continue.',visibility:'agent-only'}]}),start(),accept()]);
 expect(rows(db)).toHaveLength(0);
 applyEvents(db,'t',[message(),done()]);
 expect(rows(db)).toHaveLength(1);
 expect(row(db)).toMatchObject({kind:'update',question:'',answer:'answer'});
});
