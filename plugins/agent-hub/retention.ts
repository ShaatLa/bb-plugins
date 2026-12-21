import type Database from 'better-sqlite3';

const AGE = 90 * 24 * 60 * 60 * 1000;
const BATCH = 500;
type Candidate = {rowid:number; created_at:number; dismissed_at:number|null};

// The scan is deliberately wider than the delete: protections are checked against live rows.
export function createRetention(db:Database.Database, invalidate:()=>void, warn:(error:unknown)=>void, enabled=true) {
  let stopped=false, timer:ReturnType<typeof setTimeout>|undefined, active:Promise<void>|undefined;
  const remove=db.prepare(`DELETE FROM items WHERE rowid=? AND kind='update' AND status='answered' AND asks=0
    AND read_at IS NOT NULL AND pinned=0 AND snoozed_until IS NULL AND notify_state=0
    AND owner_answer_queue_id IS NULL AND attachments='[]' AND task_key IS NULL
    AND resolve_turn_id IS NULL AND candidate IS NULL AND candidate_seq IS NULL
    AND max(created_at,updated_at,coalesce(answered_at,created_at),read_at,coalesce(dismissed_at,created_at))<?
    AND (turn_id IS NULL OR (NOT EXISTS (SELECT 1 FROM threads_state t WHERE t.thread_id=items.thread_id AND t.active_turn_id=items.turn_id)
      AND NOT EXISTS (SELECT 1 FROM turn_updates t WHERE t.thread_id=items.thread_id AND t.turn_id=items.turn_id)))
    AND NOT EXISTS (SELECT 1 FROM notices n WHERE n.id=items.id)
    AND NOT EXISTS (SELECT 1 FROM pool_entries p WHERE p.item_id=items.id)
    AND NOT EXISTS (SELECT 1 FROM request_aliases a WHERE a.thread_id=items.thread_id AND a.item_id=items.id)
    AND NOT EXISTS (SELECT 1 FROM pool_entries p WHERE p.thread_id=items.thread_id AND p.quote_seq IN (items.question_seq,items.answer_seq,items.interim_seq,items.candidate_seq))
    AND NOT EXISTS (SELECT 1 FROM items s WHERE s.thread_id=items.thread_id AND s.kind='saved' AND s.question_seq IN (items.question_seq,items.answer_seq,items.interim_seq,items.candidate_seq))`);
  const noDismiss=db.prepare(`SELECT rowid,created_at,dismissed_at FROM items INDEXED BY items_inbox
    WHERE dismissed_at IS NULL AND kind='update' AND status='answered' AND created_at<? AND (created_at,rowid)>(?,?) ORDER BY created_at,rowid LIMIT 500`);
  const dismissed=db.prepare(`SELECT rowid,created_at,dismissed_at FROM items INDEXED BY items_inbox
    WHERE dismissed_at IS NOT NULL AND dismissed_at<? AND kind BETWEEN 'update' AND 'update' AND status BETWEEN 'answered' AND 'answered' AND created_at<?
    AND (dismissed_at,kind,status,created_at,rowid)>(?,'update','answered',?,?) ORDER BY dismissed_at,kind,status,created_at,rowid LIMIT 500`);
  async function run() {
    const cutoff=Date.now()-AGE; let deleted=0;
    for (const range of [0,1]) {
      let d=Number.MIN_SAFE_INTEGER, c=Number.MIN_SAFE_INTEGER, id=0;
      while (!stopped) {
        const rows=(range===0 ? noDismiss.all(cutoff,c,id) : dismissed.all(cutoff,cutoff,d,c,id)) as Candidate[];
        if (!rows.length) break;
        const batch=db.transaction(()=>{let n=0; for (const row of rows) n+=remove.run(row.rowid,cutoff).changes; return n;})();
        deleted+=batch; if(batch && !stopped) invalidate();
        const last=rows[rows.length-1]!; d=last.dismissed_at ?? -1; c=last.created_at; id=last.rowid;
        if(rows.length<BATCH) break;
        await new Promise<void>(resolve=>setImmediate(resolve));
      }
      if(stopped) return;
    }
    db.prepare('INSERT INTO retention_status(id,completed_at,cutoff,deleted) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET completed_at=excluded.completed_at,cutoff=excluded.cutoff,deleted=excluded.deleted').run(Date.now(),cutoff,deleted);
  }
  function schedule(delay:number) {
    timer=setTimeout(()=>{timer=undefined; if(stopped) return; active=run().catch(warn).finally(()=>{active=undefined; if(!stopped) schedule(3600000);});},delay); timer.unref();
  }
  if(enabled) schedule(60000);
  return {async dispose(){stopped=true; if(timer) clearTimeout(timer); await active;}};
}
