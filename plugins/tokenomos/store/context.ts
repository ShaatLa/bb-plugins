import type { Database } from 'better-sqlite3';
import { experimental_PluginRpcRefusal } from '@get-bb/plugin-sdk';
import { BACKFILLED, RECOVERED, bandOf } from '../contract';
import { costUsd, type Overrides } from '../pricing/price';

type Snap = { thread_id:string;at:number;used_tokens:number };
type Compacted = { thread_id:string;at:number;after_tokens:number;after_known:number };
type Call = { thread_id:string;ts:number;model:string;tier:string;prompt_tokens:number;provider_thread_id:string;write_split:number;cache_write_short:number;cache_write_long:number };
const mask=BACKFILLED|RECOVERED;
/** Current context of each known thread in three reads; a thread whose context is unknown is absent. */
function contexts(db:Database,threadIds:string[]) {
  const ids=JSON.stringify(threadIds),cleared=(thread:string)=>`COALESCE((SELECT at FROM context_cleared WHERE thread_id=${thread}),-1)`;
  const byThread=<T extends {thread_id:string}>(rows:unknown[])=>new Map((rows as T[]).map(r=>[r.thread_id,r]));
  const calls=byThread<Call>(db.prepare(`SELECT r.* FROM json_each(?) j CROSS JOIN threads t ON t.id=j.value CROSS JOIN usage_raw r ON r.rowid=(
    SELECT u.rowid FROM usage_raw u WHERE u.thread_id=t.id AND u.provider=t.provider_id AND u.conv='' AND (u.flags & ?)=0 AND u.ts>${cleared('t.id')} ORDER BY u.ts DESC,u.key DESC LIMIT 1)`).all(ids,mask));
  const snaps=byThread<Snap>(db.prepare(`SELECT s.thread_id,s.at,s.used_tokens FROM context_last s
    WHERE s.thread_id IN (SELECT value FROM json_each(?)) AND s.at>${cleared('s.thread_id')}`).all(ids));
  const compacted=byThread<Compacted>(db.prepare(`SELECT c.thread_id,c.at,c.after_tokens,c.after_known FROM json_each(?) j CROSS JOIN compactions c ON c.rowid=(
    SELECT k.rowid FROM compactions k WHERE k.thread_id=j.value AND k.at>${cleared('j.value')} ORDER BY k.at DESC,k.seq DESC LIMIT 1)`).all(ids));
  return new Map(threadIds.flatMap(threadId=>{
    const context=resolveContext(calls.get(threadId),snaps.get(threadId),compacted.get(threadId));
    return context ? [[threadId,context] as const] : [];
  }));
}
/** The newest of the last own call, the last snapshot and the last compaction since the clear boundary. */
function resolveContext(call:Call|undefined,snap:Snap|undefined,compact:Compacted|undefined) {
  let contextTokens:number|null=call?.prompt_tokens ?? null, at=call?.ts ?? -1;
  if (snap && snap.at>at) {contextTokens=snap.used_tokens;at=snap.at;}
  if (compact && compact.at>at) { if (!compact.after_known) return null; contextTokens=compact.after_tokens; }
  if(contextTokens===null)return null;
  const writeKind=call?.write_split && !!call.cache_write_long!==!!call.cache_write_short ? (call.cache_write_long ? 'long' : 'short') : null;
  return {contextTokens,model:call?.model ?? 'unknown',tier:call?.tier ?? 'unknown',band:bandOf(contextTokens),lastCallAt:call?.ts ?? null,session:call?.provider_thread_id ?? '',writeKind};
}
export function currentContext(db:Database,threadId:string) {
  if (!db.prepare('SELECT 1 FROM threads WHERE id=?').get(threadId)) return null;
  return contexts(db,[threadId]).get(threadId) ?? null;
}
export function wakeCost(db:Database,threadId:string,now:number,overrides:Overrides={}) {
  const thread=db.prepare('SELECT provider_id FROM threads WHERE id=?').get(threadId) as {provider_id:string}|undefined;
  if (!thread) throw new experimental_PluginRpcRefusal({code:'not_found',message:`Unknown thread: ${threadId}. Pass a BB thread id (thr_...) as listed by \`bb thread list\`.`});
  const c=currentContext(db,threadId),claude=thread.provider_id==='claude-code';
  let ttlMinutes=claude?60:30,ttlSource:'observed'|'assumed'='assumed',kind=c?.session ? c.writeKind : null;
  if (c?.session) {
    if (claude && kind) {ttlMinutes=kind==='long'?60:5;ttlSource='observed';}
    else {
      const ttl=db.prepare('SELECT ttl_ms FROM cache_ttl WHERE thread_id=? AND provider_thread_id=? AND at>=? ORDER BY at DESC LIMIT 1').get(threadId,c.session,c.lastCallAt) as {ttl_ms:number}|undefined;
      if (ttl) {ttlMinutes=ttl.ttl_ms/60000;ttlSource='observed';}
    }
  }
  const idleMinutes=c?.lastCallAt!=null ? Math.max(0,(now-c.lastCallAt)/60000) : null;
  const price=(warm:boolean) => c ? costUsd({freshIn:!warm&&!claude?c.contextTokens:0,cacheRead:warm?c.contextTokens:0,cacheWriteShort:!warm&&claude&&kind==='short'?c.contextTokens:0,cacheWriteLong:!warm&&claude&&kind!=='short'?c.contextTokens:0,output:0},c.model,c.tier,c.band,overrides) : null;
  return {threadId,provider:thread.provider_id,model:c?.model ?? 'unknown',contextTokens:c?.contextTokens ?? null,lastCallAt:c?.lastCallAt ?? null,idleMinutes,ttlMinutes,ttlSource,cacheLikelyExpired:idleMinutes===null?null:idleMinutes>ttlMinutes,coldCostUsd:price(false),warmCostUsd:price(true)};
}
export function watchlist(db:Database,now:number,threshold:number,overrides:Overrides={}) {
  // One ts-bounded candidate scan; cap the expensive per-thread work before resolving context.
  const candidates=db.prepare(`SELECT r.thread_id,t.title,t.provider_id,MAX(r.ts) last FROM usage_raw r JOIN threads t ON t.id=r.thread_id
    WHERE r.ts>=? AND r.ts<=? AND r.conv='' AND r.provider=t.provider_id AND (r.flags & ?)=0
    GROUP BY r.thread_id ORDER BY last DESC,r.thread_id LIMIT 200`).all(now-3600000,now,mask) as {thread_id:string;title:string;provider_id:string}[];
  const known=contexts(db,candidates.map(t=>t.thread_id));
  const large=candidates.flatMap(thread=>{
    const c=known.get(thread.thread_id);
    return !c || c.lastCallAt===null || c.contextTokens<threshold ? [] : [{thread,c,lastCallAt:c.lastCallAt}];
  });
  type Row={thread_id:string;model:string;tier:string;band:number;provider:string;fresh_in:number;cache_read:number;cache_write_short:number;cache_write_long:number;output:number};
  const hour=new Map<string,Row[]>(large.map(l=>[l.thread.thread_id,[]]));
  for(const r of db.prepare(`SELECT thread_id,model,tier,band,provider,fresh_in,cache_read,cache_write_short,cache_write_long,output FROM usage_raw
    WHERE thread_id IN (SELECT value FROM json_each(?)) AND ts>=? AND ts<=?`).all(JSON.stringify([...hour.keys()]),now-3600000,now) as Row[]) hour.get(r.thread_id)!.push(r);
  const items=large.map(({thread,c,lastCallAt})=>{
    const rows=hour.get(thread.thread_id)!;
    const costs=rows.map(r=>r.provider==='local-models'?0:costUsd({freshIn:r.fresh_in,cacheRead:r.cache_read,cacheWriteShort:r.cache_write_short,cacheWriteLong:r.cache_write_long,output:r.output},r.model,r.tier,r.band,overrides));
    const readCostPerCallUsd=costUsd({freshIn:0,cacheRead:c.contextTokens,cacheWriteShort:0,cacheWriteLong:0,output:0},c.model,c.tier,c.band,overrides);
    return {threadId:thread.thread_id,title:thread.title,provider:thread.provider_id,model:c.model,contextTokens:c.contextTokens,callsLastHour:rows.length,readCostPerCallUsd,costLastHourUsd:costs.some(v=>v===null)?null:costs.reduce<number>((a,b)=>a+(b??0),0),lastCallAt};
  });
  return {items:items.sort((a,b)=>(b.costLastHourUsd??-1)-(a.costLastHourUsd??-1)||b.lastCallAt-a.lastCallAt).slice(0,20)};
}
