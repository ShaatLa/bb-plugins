import {describe,it,expect,vi} from 'vitest';
import Database from 'better-sqlite3';
import {migrations} from './schema';
import {createRetention} from './retention';

const now=1800000000000, cutoff=now-90*86400000;
function setup(){const db=new Database(':memory:'); db.exec(migrations.join('\n')); return db;}
function add(db:Database.Database,id:string,at:number,dismissed=false) {db.prepare(`INSERT INTO items(id,kind,thread_id,status,question,created_at,updated_at,read_at,dismissed_at) VALUES (?,'update','t','answered','q',?,?,?,?)`).run(id,at,at,at,dismissed ? at : null);}
describe('retention',()=>{
 it('expires only eligible rows in both index ranges after scanning protected batches, and repeats safely',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now); const db=setup();
  for(let i=0;i<501;i++){add(db,`p${i}`,cutoff-3000+i); db.prepare('UPDATE items SET pinned=1 WHERE id=?').run(`p${i}`);}
  add(db,'old',cutoff-1000); add(db,'dismissed',cutoff-1000,true); add(db,'boundary',cutoff+60000); add(db,'recent-read',cutoff-1000); db.prepare('UPDATE items SET read_at=? WHERE id=?').run(now+60000,'recent-read');
  add(db,'linked',cutoff-1000); db.prepare("INSERT INTO request_aliases VALUES ('t','r','linked')").run();
  const invalidate=vi.fn(); const retention=createRetention(db,invalidate,e=>{throw e;});
  await vi.advanceTimersByTimeAsync(60001);
  expect(db.prepare("SELECT id FROM items WHERE id IN ('old','dismissed','boundary','recent-read','linked') ORDER BY id").all()).toEqual([{id:'boundary'},{id:'linked'},{id:'recent-read'}]);
  expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:2}); expect(invalidate).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3600001); expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:1});
  await vi.advanceTimersByTimeAsync(3600001); expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:0});
  await retention.dispose(); db.close(); vi.useRealTimers();
 });
 it('preserves active, referenced and actionable rows',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now); const db=setup();
  const fields:Record<string,string>={unread:'read_at=NULL',pinned:'pinned=1',snoozed:'snoozed_until=1',notify:'notify_state=2',queued:"owner_answer_queue_id='queue'",attached:"attachments='[1]'",task:"task_key='EXA-1'",candidate:"candidate='pending'",resolving:"resolve_turn_id='turn'",asks:'asks=1',recentAnswer:`answered_at=${now}`};
  for(const [id,update] of Object.entries(fields)){add(db,id,cutoff-1000); db.prepare(`UPDATE items SET ${update} WHERE id=?`).run(id);}
  for(const id of ['active','turn','pool','anchor','savedAnchor','notice']) add(db,id,cutoff-1000);
  db.prepare("UPDATE items SET turn_id='a' WHERE id='active'").run();
  db.prepare("INSERT INTO threads_state(thread_id,last_seq,updated_at,active_turn_id) VALUES ('t',1,1,'a')").run();
  db.prepare("UPDATE items SET turn_id='b' WHERE id='turn'").run(); db.prepare("INSERT INTO turn_updates(thread_id,turn_id) VALUES ('t','b')").run();
  db.prepare("INSERT INTO pool_entries(id,thread_id,quote,item_id,created_at,updated_at) VALUES ('p','t','q','pool',1,1)").run();
  db.prepare("UPDATE items SET answer_seq=55 WHERE id='anchor'").run(); db.prepare("INSERT INTO pool_entries(id,thread_id,quote,quote_seq,created_at,updated_at) VALUES ('p2','t','q',55,1,1)").run();
  db.prepare("UPDATE items SET question_seq=56 WHERE id='savedAnchor'").run(); db.prepare("INSERT INTO items(id,kind,thread_id,status,question,question_seq,created_at,updated_at) VALUES ('saved','saved','t','saved','q',56,1,1)").run();
  db.prepare("INSERT INTO notices(id,source,tick_id,project_id,body,bytes,created_at) VALUES ('notice','s','tick','p','body',4,1)").run();
  const retention=createRetention(db,()=>{},e=>{throw e;}); await vi.advanceTimersByTimeAsync(60001);
  expect((db.prepare('SELECT count(*) AS n FROM items').get() as {n:number}).n).toBe(Object.keys(fields).length+7);
  expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:0});
  await retention.dispose(); db.close(); vi.useRealTimers();
 });
 it('stops between batches without replacing the last completed pass',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now); const db=setup();
  db.prepare('INSERT INTO retention_status VALUES (1,1,1,7)').run();
  for(let i=0;i<501;i++) add(db,`row${i}`,cutoff-1000);
  const retention=createRetention(db,()=>{},e=>{throw e;});
  await vi.advanceTimersByTimeAsync(60000);
  const disposing=retention.dispose(); await vi.advanceTimersByTimeAsync(1); await disposing;
  expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:7});
  expect((db.prepare('SELECT count(*) AS n FROM items').get() as {n:number}).n).toBe(1);
  db.close(); vi.useRealTimers();
 });

 it('checks references added between batches against the live row',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now); const db=setup();
  for(let i=0;i<500;i++) add(db,`first${i}`,cutoff-2000+i);
  add(db,'later',cutoff-1000);
  const retention=createRetention(db,()=>{db.prepare("INSERT OR IGNORE INTO request_aliases VALUES ('t','later-request','later')").run();},e=>{throw e;});
  await vi.advanceTimersByTimeAsync(60001);
  expect(db.prepare('SELECT id FROM items').all()).toEqual([{id:'later'}]);
  expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:500});
  await retention.dispose(); db.close(); vi.useRealTimers();
 });

 it('continues past more than 500 protected dismissed updates',async()=>{
  vi.useFakeTimers(); vi.setSystemTime(now); const db=setup();
  for(let i=0;i<501;i++){add(db,`dismissed-protected-${i}`,cutoff-3000+i,true); db.prepare('UPDATE items SET pinned=1 WHERE id=?').run(`dismissed-protected-${i}`);}
  add(db,'dismissed-expired',cutoff-1000,true);
  const retention=createRetention(db,()=>{},e=>{throw e;}); await vi.advanceTimersByTimeAsync(60001);
  expect(db.prepare("SELECT id FROM items WHERE id='dismissed-expired'").get()).toBeUndefined();
  expect((db.prepare('SELECT count(*) AS n FROM items').get() as {n:number}).n).toBe(501);
  expect(db.prepare('SELECT deleted FROM retention_status').get()).toEqual({deleted:1});
  await retention.dispose(); db.close(); vi.useRealTimers();
 });

});
