import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import type { Cost } from './contract.js';
import { deliveryTurns, deliveryUsage } from './store/read.js';
import { PRICE_TABLE_VERSION, type Overrides } from './pricing/price.js';
import { cardSchema, historySchema, projectsSchema, periodSchema, deliveryInput } from './delivery-contract.js';
type Card = z.infer<typeof cardSchema>;
type Project = z.infer<typeof projectsSchema>['projects'][number];
type Period = z.infer<typeof periodSchema>;
type Options = { now:number; rawRetentionDays:number; rollupRetentionDays:number; overrides:Overrides; priceOverridesError?:string|null };
const blank = (): Cost => ({ usd:0, tokens:{freshIn:0,cacheRead:0,cacheWrite:0,output:0}, partial:false, estimated:false });
function add(a:Cost,b:Cost, weight=1) { if (weight <= 0) return; a.usd = b.usd === null ? (a.usd === 0 ? null : a.usd) : (a.usd ?? 0)+b.usd*weight; for (const k of Object.keys(a.tokens) as (keyof Cost['tokens'])[]) a.tokens[k]+=b.tokens[k]*weight; a.partial ||= b.partial; a.estimated ||= b.estimated; }
const ms = (s:string) => Date.parse(s);
const overlap = (a:number,b:number,c:number,d:number) => Math.max(0,Math.min(b,d)-Math.max(a,c));
const unique = (xs:string[]) => [...new Set(xs)];
const cov = (reasons:string[]) => ({ partial:reasons.length>0, reasons:unique(reasons) });
function statOf(values:number[], partial:boolean, p90=false) { values.sort((a,b)=>a-b); const n=values.length, mid=Math.floor(n/2); return { value:n ? p90 ? values[Math.floor(.9*(n-1))] : n%2 ? values[mid] : (values[mid-1]+values[mid])/2 : null, samples:n, partial }; }
function unavailable(from:number,to:number,reason:string):Period { return { from:new Date(from).toISOString(),to:new Date(to).toISOString(),available:false,coverage:cov([reason]),projectSpend:null,directSpend:null,coordination:null,doneCards:null,fullCostPerDoneCardUsd:null,fullCostCoverage:{...cov([reason]),estimated:false},cards:[],prs:[],prCoverage:cov([reason]),roles:[],quality:{ firstApprovals:null,reviewed:null,withoutVerdict:null,firstApprovalFraction:null,rework:null,coverage:cov([reason]) } }; }
function roleSets(p:Project) { const ids=p.statuses?.map(s=>s.id); const filter=(a:string[])=>ids?.length ? a.filter(s=>ids.includes(s)) : a; const w=p.workflowPolicy; const done=w?.doneStatus===undefined?'done':w.doneStatus, canceled=w?.canceledStatus===undefined?'canceled':w.canceledStatus; return { notStarted:filter(w?.notStartedStatuses??['backlog','todo']), closed:unique([...filter(w?.closedStatuses??['done','canceled']),...filter([done,canceled].filter((x):x is string=>x!==null))]), canceled }; }
type Unit = ReturnType<typeof deliveryUsage>['units'][number];
type Turn = ReturnType<typeof deliveryTurns>[number];
type Data = { usage: ReturnType<typeof deliveryUsage>; units: Map<string, Unit[]>; turns: Map<string, Turn[]> };
const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));
function loadData(db:Database, cards:Card[], bbProjectId:string, from:number,to:number,o:Options):Data {
  const spans=cards.flatMap(c=>c.sessions.flatMap(s=>s.spans));
  const start=spans.reduce((min,s)=>Math.min(min,ms(s.from)),from);
  const usage=deliveryUsage(db,bbProjectId,start,to,o);
  const units=new Map<string,Unit[]>(),turns=new Map<string,Turn[]>();
  for(const u of usage.units) { const rows=units.get(u.threadId)??[]; rows.push(u); units.set(u.threadId,rows); }
  for(const t of deliveryTurns(db,unique(cards.flatMap(c=>c.sessions.map(s=>s.threadId))))) { const rows=turns.get(t.threadId)??[]; rows.push(t); turns.set(t.threadId,rows); }
  return {usage,units,turns};
}
async function period(cards:Card[], project:Project, from:number,to:number,o:Options,data:Data, capture?: { relevant: {c:Card; outcome:string|null}[] }):Promise<Period> {
  const roles=roleSets(project), floor=o.now-o.rollupRetentionDays*86_400_000;
  if (to <= floor) return unavailable(from,to,'retention_expired');
  const allSpans=cards.flatMap(c=>c.sessions.flatMap(s=>s.spans.map(x=>({ card:c,threadId:s.threadId,role:s.role,from:ms(x.from),to:x.to===null?o.now:ms(x.to) }))));
  const {usage,units:unitIndex,turns:turnIndex}=data;
  const baseReasons=usage.reasons.filter(r=>r!=='retention_expired'); if(from<floor) baseReasons.push('retention_expired');
  type S = typeof allSpans[number]; type U = typeof usage.units[number];
  function amount(_units:U[], spans:S[], lo:number,hi:number, only?:string) {
    const result=blank(), grouped=new Map<string,S[]>();
    for(const s of spans) if(only===undefined || only===s.threadId) { const list=grouped.get(s.threadId)??[]; list.push(s); grouped.set(s.threadId,list); }
    for(const [threadId,owned] of grouped) for(const unit of unitIndex.get(threadId)??[]) {
      if (!unit.hourly) { if(unit.from>=lo && unit.from<hi && owned.some(s=>s.from<=unit.from && unit.from<s.to)) add(result,unit.cost); }
      else { let length=0; for(const s of owned) length+=overlap(unit.from,unit.to,Math.max(lo,s.from),Math.min(hi,s.to)); const weight=Math.min(1,length/(unit.to-unit.from)); if(weight) { add(result,unit.cost,weight); if(weight<1) result.estimated=true; } }
    }
    return result;
  }
  function timing(spans:S[],lo:number,hi:number) { let work=0,first=Infinity,last=-Infinity,missing=false; for(const s of spans) for(const t of turnIndex.get(s.threadId)??[]) { if(!t.startedAt||!t.completedAt||t.completedAt<t.startedAt) { missing=true; continue; } const a=Math.max(s.from,lo,t.startedAt),b=Math.min(s.to,hi,t.completedAt); if(a<b) { work+=b-a;first=Math.min(first,a);last=Math.max(last,b); } } return { work, lifetime:first===Infinity?null:last-first, missing }; }
  const projectSpend=blank(), directSpend=blank(), coordination=blank();
  const spansByThread=new Map<string,S[]>(), spansByCard=new Map<string,S[]>();
  for(const s of allSpans) { const t=spansByThread.get(s.threadId)??[]; t.push(s); spansByThread.set(s.threadId,t); const c=spansByCard.get(s.card.key)??[]; c.push(s); spansByCard.set(s.card.key,c); }
  for(const unit of usage.units) {
    const inWindow=unit.hourly?overlap(unit.from,unit.to,from,to)/(unit.to-unit.from):Number(unit.from>=from&&unit.from<to);
    if(!inWindow) continue;
    const spans=spansByThread.get(unit.threadId)??[];
    let owned=unit.hourly ? spans.reduce((n,s)=>n+overlap(unit.from,unit.to,Math.max(from,s.from),Math.min(to,s.to)),0)/(unit.to-unit.from) : Number(spans.some(s=>s.from<=unit.from&&unit.from<s.to));
    owned=Math.min(inWindow,owned); add(projectSpend,unit.cost,inWindow); add(directSpend,unit.cost,owned); add(coordination,unit.cost,inWindow-owned);
    if(unit.hourly && inWindow<1) projectSpend.estimated=true;
    if(unit.hourly && owned>0 && owned<1) directSpend.estimated=true;
    if(unit.hourly && inWindow-owned>0 && inWindow-owned<1) coordination.estimated=true;
  }
  const outcomes = cards.map(c=>{ const active=c.statuses.find(s=>ms(s.from)<to && (s.to===null||ms(s.to)>=to)); const status=active?.status??null; let close:number|null=null; if(status && roles.closed.includes(status)) { const index=c.statuses.indexOf(active!); let i=index; while(i>0 && c.statuses[i-1].status!==null && roles.closed.includes(c.statuses[i-1].status!)) i--; close= i>0 ? ms(c.statuses[i].from) : null; if(c.closedAt && ms(c.closedAt)<to && c.outcome && index===c.statuses.length-1) close=ms(c.closedAt); } const outcome=status && roles.closed.includes(status) ? status===roles.canceled?'canceled':'done' : null; return { c,close,outcome }; });
  const chosen=outcomes.filter(({c,close})=> (close!==null&&close>=from&&close<to) || c.statuses.some(s=>s.status!==null&&!roles.closed.includes(s.status)&&!roles.notStarted.includes(s.status)&&overlap(ms(s.from),s.to===null?to:ms(s.to),from,to)>0));
  const relevant=outcomes.filter(({c})=>chosen.some(x=>x.c.key===c.key) || c.prs.some(p=>p.role==='delivers'&&p.mergedAt!==null&&ms(p.mergedAt)>=from&&ms(p.mergedAt)<to) || (spansByCard.get(c.key)??[]).some(s=>overlap(s.from,s.to,from,to)>0));
  if (capture) capture.relevant=relevant;
  const relevantGaps=relevant.filter(({c})=>c.gaps.includes('session_times_incomplete'));
  if(projectSpend.partial) baseReasons.push('pricing_or_thread_coverage_incomplete');
  const ledgerReasons=[...baseReasons,...(relevantGaps.length?['session_times_incomplete']:[])];
  if(relevantGaps.length && directSpend.usd===0) directSpend.usd=null;
  for(const cost of [projectSpend,directSpend,coordination]) { cost.partial ||= (cost===projectSpend ? baseReasons : ledgerReasons).length>0; if (cost.partial && cost.usd === 0 && !usage.units.some(u => u.hourly ? overlap(u.from,u.to,from,to)>0 : u.from>=from && u.from<to)) cost.usd=null; }
  const done=chosen.filter(x=>x.c.type==='task'&&x.outcome==='done'&&x.close!==null&&x.close>=from&&x.close<to);
  const cardRows:Period['cards']=[];
  for(const [index,{c,close,outcome}] of chosen.entries()) {
    if(index%20===0) await yieldLoop();
    const end=close??to, ss=(spansByCard.get(c.key)??[]).filter(s=>s.from<end);
    const startSegment=c.statuses.find((s,i)=>i>0&&s.status!==null&&!roles.closed.includes(s.status)&&!roles.notStarted.includes(s.status)&&(c.statuses[i-1].status===null||roles.notStarted.includes(c.statuses[i-1].status!)));
    const start=startSegment?ms(startSegment.from):null, own=amount(usage.units,ss,-Infinity,end), tm=timing(ss,-Infinity,end);
    if(ss.some(s=>!turnIndex.has(s.threadId))) tm.missing=true;
    const reasons=c.gaps.filter(g=>g!=='initial_status_unknown'&&g!=='pr_state_unknown'&&g!=='role_unknown');
    if(ss.some(s=>s.from<floor)) reasons.push('retention_expired'); if(tm.missing) reasons.push('turn_times_incomplete'); if(outcome && close===null) reasons.push('close_unknown'); if(start===null) reasons.push('start_unknown');
    own.partial ||= c.gaps.includes('session_times_incomplete')||ss.some(s=>s.from<floor)||usage.reasons.some(r=>r!=='retention_expired');
    const lost=!ss.length&&c.gaps.includes('session_times_incomplete'); if(lost) own.usd=null;
    cardRows.push({key:c.key,title:c.title,outcome,directCost:own,cycleMs:start!==null&&close!==null?close-start:null,workMs:lost||tm.missing&&tm.work===0?null:tm.work,sessionCount:lost?null:new Set(ss.map(s=>s.threadId)).size,coverage:cov([...reasons,...usage.reasons.filter(r=>r!=='retention_expired')])});
  }
  const prs=new Map<string,{ repository:string;number:number;url:string;cost:Cost;split:boolean;partial:boolean }>(); let prPartial=false;
  for(const {c,close} of outcomes) { const merged=c.prs.filter(p=>p.role==='delivers' && p.mergedAt!==null && ms(p.mergedAt)<to); const uncertain=c.gaps.includes('pr_state_unknown') && c.prs.some(p=>p.role==='delivers'); prPartial ||= uncertain && relevant.some(x=>x.c.key===c.key); const inPeriod=merged.filter(p=>ms(p.mergedAt!)>=from); if(!inPeriod.length) continue; const ss=(spansByCard.get(c.key)??[]).filter(s=>s.from<(close??to)), cost=amount(usage.units,ss,-Infinity,close??to); cost.partial ||= uncertain||c.gaps.includes('session_times_incomplete')||usage.reasons.some(r=>r!=='retention_expired')||ss.some(s=>s.from<floor); if(!ss.length&&c.gaps.includes('session_times_incomplete')) cost.usd=null; for(const p of inPeriod) { const id=`${p.repository}\0${p.number}`, row=prs.get(id)??{repository:p.repository,number:p.number,url:p.url,cost:blank(),split:false,partial:false}; add(row.cost,cost,1/merged.length); row.split ||= merged.length>1; row.partial ||= cost.partial; prs.set(id,row); } }
  const rolesRows=unique(allSpans.flatMap(s=>s.role?[s.role]:[])).map(role=>{ const spans=allSpans.filter(s=>s.role===role && overlap(s.from,s.to,from,to)>0), ids=unique(spans.map(s=>s.threadId)); const samples=ids.map(id=>{ const own=amount(usage.units,spans,from,to,id), time=timing(spans.filter(s=>s.threadId===id),from,to); if(!turnIndex.has(id)) time.missing=true; return {own,time,tokens:Object.values(own.tokens).reduce((a,b)=>a+b,0)}; }); const partial=usage.reasons.some(r=>r!=='retention_expired')||from<floor||spans.some(s=>s.card.gaps.includes('session_times_incomplete'))||samples.some(s=>s.own.partial||s.time.missing); const cost=amount(usage.units,spans,from,to); cost.partial ||= partial; return {role,total:cost,sessions:ids.length,medianUsd:statOf(samples.flatMap(s=>s.own.usd===null?[]:[s.own.usd]),partial),p90Usd:statOf(samples.flatMap(s=>s.own.usd===null?[]:[s.own.usd]),partial,true),medianWorkMs:statOf(samples.flatMap(s=>s.time.missing&&s.time.work===0?[]:[s.time.work]),partial),medianLifetimeMs:statOf(samples.flatMap(s=>s.time.lifetime===null?[]:[s.time.lifetime]),partial),medianTokens:statOf(samples.map(s=>s.tokens),partial)}; }).filter(r=>r.sessions);
  const missingRoles=relevant.some(({c})=>c.gaps.includes('role_unknown')) || allSpans.some(s=>!s.role&&overlap(s.from,s.to,from,to)>0); const reviewed=done.map(({c,close})=>c.reviews.filter(r=>r.kind==='code'&&ms(r.at)<=(close??to)).sort((a,b)=>ms(a.at)-ms(b.at))[0]).filter((r):r is NonNullable<typeof r>=>!!r); const approvals=reviewed.filter(r=>r.verdict==='approve').length;
  const rework=blank(); for(const {c,close} of relevant) { const reject=c.reviews.filter(r=>r.kind==='code'&&r.verdict==='changes'&&ms(r.at)<(close??to)).sort((a,b)=>ms(a.at)-ms(b.at))[0]; if(reject) add(rework,amount(usage.units,allSpans.filter(s=>s.card.key===c.key&&(s.role==='executor'||s.role==='impl'||s.role==='review'||s.role==='reviewer')),Math.max(from,ms(reject.at)),Math.min(to,close??to))); }
  const qualityReasons=[...ledgerReasons,...(missingRoles?['role_unknown']:[])]; rework.partial ||= qualityReasons.length>0;
  return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),available:true,coverage:cov([...ledgerReasons,...(missingRoles?['role_unknown']:[])]),projectSpend,directSpend,coordination,doneCards:done.length,fullCostPerDoneCardUsd:done.length&&projectSpend.usd!==null?projectSpend.usd/done.length:null,fullCostCoverage:{...cov([...usage.reasons.filter(r=>r!=='retention_expired'),...(from<floor?['retention_expired']:[]),...(projectSpend.partial?['project_spend_partial']:[])]),estimated:projectSpend.estimated},cards:cardRows,prs:[...prs.values()],prCoverage:cov(prPartial?['pr_state_unknown']:[]),roles:rolesRows,quality:{firstApprovals:approvals,reviewed:reviewed.length,withoutVerdict:done.length-reviewed.length,firstApprovalFraction:reviewed.length?approvals/reviewed.length:null,rework,coverage:cov(qualityReasons)}};
}
async function history(sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,to:number) {
  const signal=AbortSignal.timeout(15_000); const list=await sdk.plugins.list({signal}); const wb=list.plugins.find(p=>p.id==='work-board'); if(!wb) throw Error('work_board_missing'); if(!wb.enabled) throw Error('work_board_disabled'); const match=/^(\d+)\.(\d+)\.(\d+)(?:$|\+)/.exec(wb.version); if(!match || Number(match[1])===0 && (Number(match[2])<257)) throw Error('work_board_outdated');
    const projects=projectsSchema.parse(await sdk.plugins.callRpc({pluginId:'work-board',method:'listProjects',input:{},outputSchema:projectsSchema,signal})).projects; const p=projects.find(p=>p.id===input.projectId); if(!p) throw Error('tracker_not_found'); if(!p.linkedBbProjectId) throw Error('project_link_missing'); const bbProjectId=p.linkedBbProjectId; const sharedSpendPool=projects.filter(x=>x.linkedBbProjectId===bbProjectId).length>1;
    const cards:Card[]=[]; let cursor:string|undefined; const seen=new Set<string>(); do { const page=historySchema.parse(await sdk.plugins.callRpc({pluginId:'work-board',method:'deliveryHistory',input:{projectId:input.projectId,from:'1970-01-01T00:00:00.000Z',to:new Date(to).toISOString(),limit:200,...cursor?{cursor}:{}},outputSchema:historySchema,signal})); cards.push(...page.cards); if(page.nextCursor && seen.has(page.nextCursor)) throw Error('history_cursor_repeated'); cursor=page.nextCursor??undefined; if(cursor) seen.add(cursor); } while(cursor);
  return {p,bbProjectId,sharedSpendPool,cards};
}
export async function economics(db:Database,sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,o:Options) {
  const from=ms(input.from),to=ms(input.to); if(to>o.now) throw new Error('The reporting window must have elapsed');
  const previousFrom=from-(to-from), currentEmpty=(reason:string)=>unavailable(from,to,reason), previousEmpty=(reason:string)=>unavailable(previousFrom,from,reason);
  let current:Period,previous:Period,bbProjectId:string|null=null,sharedSpendPool:boolean|null=null;
  try { const resolved=await history(sdk,input,to); const {p,cards}=resolved; bbProjectId=resolved.bbProjectId; sharedSpendPool=resolved.sharedSpendPool;
    let data:Data|undefined;
    try { data=loadData(db,cards,bbProjectId,previousFrom,to,o); } catch { /* Retry each window independently. */ }
    try { current=await period(cards,p,from,to,o,data??loadData(db,cards,bbProjectId,from,to,o)); } catch { current=currentEmpty('usage_read_failed'); }
    try { previous=await period(cards,p,previousFrom,from,o,data??loadData(db,cards,bbProjectId,previousFrom,from,o)); } catch { previous=previousEmpty('usage_read_failed'); }
  } catch(e) { const reason=e instanceof Error && /^(work_board_|tracker_not_found|project_link_missing|history_cursor_repeated)/.test(e.message)?e.message:'work_board_incompatible_or_history_failed'; current=currentEmpty(reason);previous=previousEmpty(reason); }
  const diff=(a:number|null|undefined,b:number|null|undefined)=>a==null||b==null?null:a-b;
  return {version:1 as const,trackerId:input.projectId,bbProjectId,sharedSpendPool,priceVersion:PRICE_TABLE_VERSION,current,previous,differencesCoverage:{...cov([...current.coverage.reasons,...previous.coverage.reasons,...(current.projectSpend?.partial||previous.projectSpend?.partial?['project_spend_partial']:[])]),estimated:!!(current.projectSpend?.estimated||previous.projectSpend?.estimated)},differences:{projectSpendUsd:diff(current.projectSpend?.usd,previous.projectSpend?.usd),directSpendUsd:diff(current.directSpend?.usd,previous.directSpend?.usd),coordinationUsd:diff(current.coordination?.usd,previous.coordination?.usd),doneCards:diff(current.doneCards,previous.doneCards),fullCostPerDoneCardUsd:diff(current.fullCostPerDoneCardUsd,previous.fullCostPerDoneCardUsd),firstApprovalFraction:diff(current.quality.firstApprovalFraction,previous.quality.firstApprovalFraction),reworkUsd:diff(current.quality.rework?.usd,previous.quality.rework?.usd)}};
}

/** Export the same priced ledger and allocation used by the report. */
export async function exportDelivery(db:Database,sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,o:Options) {
  const from=ms(input.from), to=ms(input.to);
  if(to>o.now) throw new Error('The reporting window must have elapsed');
  const {p,bbProjectId,sharedSpendPool,cards}=await history(sdk,input,to);
  const data=loadData(db,cards,bbProjectId,from,to,o);
  const capture:{relevant:{c:Card;outcome:string|null}[]}={relevant:[]};
  const report=await period(cards,p,from,to,o,data,capture);
  if(!report.available) throw new Error(report.coverage.reasons.join(', '));
  const reportCards=new Map(report.cards.map(c=>[c.key,c]));
  const cardRows=capture.relevant.map(({c,outcome})=>({key:c.key,type:c.type,outcome,gaps:c.gaps,reviews:c.reviews.filter(r=>ms(r.at)<to),economics:reportCards.has(c.key) ? (({title:_title,...row})=>row)(reportCards.get(c.key)!) : null}));
  const sessionRows=new Map<string,{cardKey:string;threadId:string;role:string|null;spans:{from:string;to:string}[]}>();
  for(const {c} of capture.relevant) for(const s of c.sessions) {
    const spans=s.spans.flatMap(x=>{const a=Math.max(from,ms(x.from)),b=Math.min(to,x.to===null?to:ms(x.to));return a<b?[{from:new Date(a).toISOString(),to:new Date(b).toISOString()}]:[];});
    if(!spans.length && s.spans.length) continue;
    const key=JSON.stringify([c.key,s.threadId,s.role]);
    const row=sessionRows.get(key)??{cardKey:c.key,threadId:s.threadId,role:s.role,spans:[]};
    row.spans.push(...spans); sessionRows.set(key,row);
  }
  const sessions=[...sessionRows.values()];
  const prs=report.prs.map(({url:_url,...row})=>({...row,cardKeys:capture.relevant.filter(({c})=>c.prs.some(pr=>pr.role==='delivers'&&pr.repository===row.repository&&pr.number===row.number&&pr.mergedAt!==null&&ms(pr.mergedAt)>=from&&ms(pr.mergedAt)<to)).map(({c})=>c.key)}));
  const spend=data.usage.units.flatMap(u=>{
    const a=u.hourly?Math.max(u.from,from):u.from,b=u.hourly?Math.min(u.to,to):u.to;
    if(u.hourly?a>=b:a<from||a>=to) return [];
    const weight=u.hourly?(b-a)/(u.to-u.from):1;
    const cost:Cost={...u.cost,usd:u.cost.usd===null?null:u.cost.usd*weight,tokens:{freshIn:u.cost.tokens.freshIn*weight,cacheRead:u.cost.tokens.cacheRead*weight,cacheWrite:u.cost.tokens.cacheWrite*weight,output:u.cost.tokens.output*weight},estimated:u.cost.estimated||weight<1};
    return [{threadId:u.threadId,from:a,to:b,hourly:u.hourly,cost}];
  });
  return {manifest:{version:1 as const,trackerId:input.projectId,bbProjectId,sharedSpendPool,priceVersion:PRICE_TABLE_VERSION,from:report.from,to:report.to,coverage:report.coverage,prCoverage:report.prCoverage},cards:cardRows,sessions,prs,spend};
}
