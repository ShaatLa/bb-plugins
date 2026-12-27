import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import type { Cost, Range } from './contract.js';
import { deliveryTurns, deliveryUsage, fraction, rangeBounds, recordedFrom, shiftWindow, type Interval } from './store/read.js';
import { PRICE_TABLE_VERSION, type Overrides } from './pricing/price.js';
import { cardSchema, managerSchema, historySchema, projectsSchema, periodSchema, trendPeriodSchema, deliveryInput, buildTimesSchema, type ExportCard, type ExportSession, type ExportPr, type ExportSpend, type ExportManifest } from './delivery-contract.js';
type Card = z.infer<typeof cardSchema>;
type Manager = z.infer<typeof managerSchema>;
type Project = z.infer<typeof projectsSchema>['projects'][number];
type Period = z.infer<typeof periodSchema>;
type Options = { now:number; rawRetentionDays:number; overrides:Overrides; priceOverridesError?:string|null; recordedFrom?:number };
/** A model is compared only from this many sessions, and the executor also from this many reviewed tasks. */
const ENOUGH = 10;
const MODEL_ROLES = [['executor',['executor','impl']],['review',['review','reviewer']],['plan-review',['plan-review']],['critic',['critic']]] as const;
const tokensOf = (c:Cost) => Object.values(c.tokens).reduce((a,b)=>a+b,0);
/** Nothing before the first recorded hour is known. */
const floorOf = (o:Options) => o.recordedFrom ?? -Infinity;
const blank = (): Cost => ({ usd:0, tokens:{freshIn:0,cacheRead:0,cacheWrite:0,output:0}, partial:false, estimated:false });
function add(a:Cost,b:Cost, weight=1) { if (weight <= 0) return; a.usd = b.usd === null ? (a.usd === 0 ? null : a.usd) : (a.usd ?? 0)+b.usd*weight; for (const k of Object.keys(a.tokens) as (keyof Cost['tokens'])[]) a.tokens[k]+=b.tokens[k]*weight; a.partial ||= b.partial; a.estimated ||= b.estimated; }
const ms = (s:string) => Date.parse(s);
const overlap = (a:number,b:number,c:number,d:number) => Math.max(0,Math.min(b,d)-Math.max(a,c));
const unique = (xs:string[]) => [...new Set(xs)];
/** The length of the union of the spans inside [lo, hi). */
function covered(spans:{from:number;to:number}[],lo:number,hi:number) {
  const ranges=spans.map(s=>({from:Math.max(lo,s.from),to:Math.min(hi,s.to)})).filter(s=>s.from<s.to).sort((a,b)=>a.from-b.from);
  let length=0,end=-Infinity;
  for(const s of ranges) { length+=Math.max(0,s.to-Math.max(s.from,end)); end=Math.max(end,s.to); }
  return length;
}
const cov = (reasons:string[]) => ({ partial:reasons.length>0, reasons:unique(reasons) });
function statOf(values:number[], partial:boolean, p90=false, estimated=false) { values.sort((a,b)=>a-b); const n=values.length, mid=Math.floor(n/2); return { value:n ? p90 ? values[Math.floor(.9*(n-1))] : n%2 ? values[mid] : (values[mid-1]+values[mid])/2 : null, samples:n, partial, estimated }; }
function unavailable(from:number,to:number,reason:string):Period { return { from:new Date(from).toISOString(),to:new Date(to).toISOString(),available:false,coverage:cov([reason]),projectSpend:null,directSpend:null,coordination:null,doneCards:null,fullCostPerDoneCardUsd:null,fullCostCoverage:{...cov([reason]),estimated:false},medianDirectUsd:statOf([],true),medianCycleMs:statOf([],true),medianWorkMs:statOf([],true),medianPrUsd:statOf([],true),reworkShare:{value:null,partial:true,estimated:false},spendGroups:[],cards:[],cardTime:{shares:null,samples:0,coverage:cov([reason])},prs:[],prSummary:prSummaryOf([],true),prCoverage:cov([reason]),roles:[],quality:{ firstApprovals:null,reviewed:null,withoutVerdict:null,firstApprovalFraction:null,rework:null,coverage:cov([reason]) },codeRejections:null,losses:null,models:[] }; }
type Pr = Period['prs'][number];
function prSummaryOf(prs:Pr[],unsure:boolean):Period['prSummary'] {
  const known=(read:(p:Pr)=>number|null)=>prs.flatMap(p=>{const v=read(p);return v===null?[]:[v];});
  const median=(read:(p:Pr)=>number|null,partial=false)=>{const values=known(read);return statOf(values,unsure||partial||values.length<prs.length);};
  const ciPartial=prs.some(p=>p.ciPartial), reruns=known(p=>p.reruns);
  return { merged:prs.length, openToMergeMs:median(p=>p.openToMergeMs), changedLines:median(p=>p.additions===null||p.deletions===null?null:p.additions+p.deletions), changedFiles:median(p=>p.changedFiles), buildMs:median(p=>p.buildMs,ciPartial), queueMs:median(p=>p.queueMs,ciPartial),
    reruns:{ total:reruns.length?reruns.reduce((a,b)=>a+b,0):null, prs:reruns.length?reruns.filter(n=>n>0).length:null, samples:reruns.length, partial:unsure||ciPartial||reruns.length<prs.length } };
}
const prId = (repository:string,number:number) => `${repository}\0${number}`;
type CiItem = z.infer<typeof buildTimesSchema>['items'][number] & Pick<z.infer<typeof buildTimesSchema>,'checkedAt'|'stale'|'coveredSince'>;
/** CI Dashboard's stored build times of the PRs merged in the windows. A batch that fails leaves its PRs out. */
async function ciTimes(sdk:PluginBbSdk,cards:Card[],windows:{from:number;to:number}[]) {
  const repositories=new Map<string,Set<number>>();
  for(const c of cards) for(const p of c.prs) {
    if(p.role!=='delivers'||p.mergedAt===null) continue;
    const at=ms(p.mergedAt); if(!windows.some(w=>at>=w.from&&at<w.to)) continue;
    repositories.set(p.repository,(repositories.get(p.repository)??new Set<number>()).add(p.number));
  }
  const times=new Map<string,CiItem>(); if(!repositories.size) return times;
  const signal=AbortSignal.timeout(15_000);
  for(const [repository,numbers] of repositories) {
    const refs=[...numbers].map(n=>`pr:${n}`);
    for(let i=0;i<refs.length;i+=200) {
      try {
        const {items,checkedAt,stale,coveredSince}=buildTimesSchema.parse(await sdk.plugins.callRpc({pluginId:'ci-dashboard',method:'buildTimes.v1',input:{repository,refs:refs.slice(i,i+200)},outputSchema:buildTimesSchema,signal}));
        for(const item of items) times.set(prId(repository,Number(item.ref.slice(3))),{...item,checkedAt,stale,coveredSince});
      } catch { /* CI Dashboard is off, older or does not track the repository: these PRs have no CI times. */ }
    }
  }
  return times;
}
function roleSets(p:Project) { const w=p.workflowPolicy; const done=w?.doneStatus===undefined?'done':w.doneStatus, canceled=w?.canceledStatus===undefined?'canceled':w.canceledStatus; return { notStarted:w?.notStartedStatuses??['backlog','todo'], closed:unique([...(w?.closedStatuses??['done','canceled']),...[done,canceled].filter((x):x is string=>x!==null)]), canceled }; }
type Unit = Awaited<ReturnType<typeof deliveryUsage>>['units'][number];
type Turn = ReturnType<typeof deliveryTurns>[number];
type Data = { usage: Awaited<ReturnType<typeof deliveryUsage>>; units: Map<string, Unit[]>; turns: Map<string, Turn[]>;
  /** The real first recorded hour, whatever floor the entry point uses. Losses, models and task timing read it. */
  recorded: number };
/** When each card session now in `error` failed, and the ids bb left out (deleted threads). */
type ThreadStates = { failedAt: Map<string, number>; missing: Set<string> };
const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));
async function loadData(db:Database, cards:Card[], managers:Manager[], bbProjectId:string, from:number,to:number,o:Options):Promise<Data> {
  const sessions=new Map<string,Interval[]>();
  let start=from;
  for(const c of cards) for(const s of c.sessions) {
    const spans=sessions.get(s.threadId)??[]; sessions.set(s.threadId,spans);
    for(const x of s.spans) { spans.push([ms(x.from),x.to===null?o.now:ms(x.to)]); start=Math.min(start,ms(x.from)); }
  }
  const usage=await deliveryUsage(db,bbProjectId,sessions,start,to,o);
  const units=new Map<string,Unit[]>(),turns=new Map<string,Turn[]>();
  let unitNo=0;
  for(const u of usage.units) { if(++unitNo%2000===0) await yieldLoop(); const rows=units.get(u.threadId)??[]; rows.push(u); units.set(u.threadId,rows); }
  for(const t of deliveryTurns(db,unique([...cards.flatMap(c=>c.sessions.map(s=>s.threadId)),...managers.flatMap(m=>m.threadId?[m.threadId]:[])]))) { const rows=turns.get(t.threadId)??[]; rows.push(t); turns.set(t.threadId,rows); }
  return {usage,units,turns,recorded:recordedFrom(db,o.now)};
}
async function period(cards:Card[], managers:Manager[], project:Project, from:number,to:number,o:Options,data:Data, states:ThreadStates|null, ci:Map<string,CiItem>, capture?: { relevant: {c:Card; outcome:string|null}[] }):Promise<Period> {
  const roles=roleSets(project), floor=floorOf(o);
  if (to <= floor) return unavailable(from,to,'retention_expired');
  const managerSpans=managers.flatMap(m=>m.threadId ? [{threadId:m.threadId,from:m.from===null?-Infinity:ms(m.from),to:m.to===null?o.now:ms(m.to)}] : []);
  const allSpans=cards.flatMap(c=>c.sessions.flatMap(s=>s.spans.flatMap(x=>{
    let parts=[{from:ms(x.from),to:x.to===null?o.now:ms(x.to)}];
    for(const m of managerSpans.filter(m=>m.threadId===s.threadId)) parts=parts.flatMap(p=>m.to<=p.from||m.from>=p.to?[p]:[{from:p.from,to:Math.min(p.to,m.from)},{from:Math.max(p.from,m.to),to:p.to}].filter(y=>y.from<y.to));
    return parts.map(p=>({card:c,threadId:s.threadId,role:s.role,...p}));
  })));
  const managerCard={gaps:[]} as unknown as Card;
  const managerRoleSpans=managerSpans.map(m=>({card:managerCard,role:'manager' as string|null,...m}));
  const {usage,units:unitIndex,turns:turnIndex}=data;
  const baseReasons=usage.reasons.filter(r=>r!=='retention_expired'); if(from<floor) baseReasons.push('retention_expired');
  type S = typeof allSpans[number]; type U = typeof usage.units[number];
  /** `seen` tells whether any usage unit was counted: without one a zero is not a measurement. */
  function amount(spans:S[], lo:number,hi:number, only?:string) {
    let seen=false; const result=blank(), grouped=new Map<string,S[]>(), models=new Map<string,number>();
    const take=(unit:U,weight=1)=>{ seen=true; add(result,unit.cost,weight); const tokens=tokensOf(unit.cost)*weight; if(tokens>0) models.set(unit.model,(models.get(unit.model)??0)+tokens); };
    for(const s of spans) if(only===undefined || only===s.threadId) { const list=grouped.get(s.threadId)??[]; list.push(s); grouped.set(s.threadId,list); }
    for(const [threadId,owned] of grouped) for(const unit of unitIndex.get(threadId)??[]) {
      if (!unit.hourly) { if(unit.from>=lo && unit.from<hi && owned.some(s=>s.from<=unit.from && unit.from<s.to)) take(unit); }
      else { const length=covered(owned,Math.max(lo,unit.from),Math.min(hi,unit.to)); const weight=Math.min(1,length/(unit.to-unit.from)); if(weight) { take(unit,weight); if(weight<1) result.estimated=true; } }
    }
    return {cost:result,seen,models};
  }
  // The page and the trend pass `recordedFrom`: there a task or PR without a single usage unit is unknown, not free.
  // The public report, the CLI and the export keep their zero.
  function spent(spans:S[],hi:number) { const {cost,seen}=amount(spans,-Infinity,hi); if(!seen && o.recordedFrom!==undefined) cost.usd=null; return cost; }
  function timing(spans:S[],lo:number,hi:number) { let work=0,first=Infinity,last=-Infinity,missing=false; const intervals:{from:number;to:number}[]=[]; for(const s of spans) for(const t of turnIndex.get(s.threadId)??[]) { if(t.startedAt && t.startedAt>=Math.min(s.to,hi)) continue; if(!t.startedAt||!t.completedAt||t.completedAt<t.startedAt) { missing=true; continue; } const a=Math.max(s.from,lo,t.startedAt),b=Math.min(s.to,hi,t.completedAt); if(a<b) { work+=b-a;intervals.push({from:a,to:b});first=Math.min(first,a);last=Math.max(last,b); } } return { work, intervals, lifetime:first===Infinity?null:last-first, missing }; }
  const projectSpend=blank(), directSpend=blank(), coordination=blank();
  const spansByThread=new Map<string,S[]>(), spansByCard=new Map<string,S[]>();
  for(const s of allSpans) { const t=spansByThread.get(s.threadId)??[]; t.push(s); spansByThread.set(s.threadId,t); const c=spansByCard.get(s.card.key)??[]; c.push(s); spansByCard.set(s.card.key,c); }
  let unitNo=0;
  for(const unit of usage.units) {
    if(++unitNo%2000===0) await yieldLoop();
    const inWindow=unit.hourly?overlap(unit.from,unit.to,from,to)/(unit.to-unit.from):Number(unit.from>=from&&unit.from<to);
    if(!inWindow) continue;
    const spans=spansByThread.get(unit.threadId)??[];
    let owned=unit.hourly ? covered(spans,Math.max(from,unit.from),Math.min(to,unit.to))/(unit.to-unit.from) : Number(spans.some(s=>s.from<=unit.from&&unit.from<s.to));
    owned=Math.min(inWindow,owned);
    const manager=unit.hourly ? Math.min(inWindow,covered(managerSpans.filter(m=>m.threadId===unit.threadId),Math.max(from,unit.from),Math.min(to,unit.to))/(unit.to-unit.from)) : Number(managerSpans.some(m=>m.threadId===unit.threadId&&m.from<=unit.from&&unit.from<m.to));
    add(projectSpend,unit.cost,inWindow); add(directSpend,unit.cost,owned); add(coordination,unit.cost,Math.max(0,inWindow-owned-manager));
    if(unit.hourly && inWindow<1) projectSpend.estimated=true;
    if(unit.hourly && owned>0 && owned<1) directSpend.estimated=true;
    if(unit.hourly && inWindow-owned-manager>0 && inWindow-owned-manager<1) coordination.estimated=true;
  }
  const outcomes = cards.map(c=>{ const active=c.statuses.find(s=>ms(s.from)<to && (s.to===null||ms(s.to)>=to)); const status=active?.status??null; let close:number|null=null; if(status && roles.closed.includes(status)) { const index=c.statuses.indexOf(active!); let i=index; while(i>0 && c.statuses[i-1].status!==null && roles.closed.includes(c.statuses[i-1].status!)) i--; close= i>0 ? ms(c.statuses[i].from) : null; if(c.closedAt && ms(c.closedAt)<to && c.outcome && index===c.statuses.length-1) close=ms(c.closedAt); } const outcome=status && roles.closed.includes(status) ? status===roles.canceled?'canceled':'done' : null; return { c,close,outcome }; });
  const chosen=outcomes.filter(({c,close})=> (close!==null&&close>=from&&close<to) || c.statuses.some(s=>s.status!==null&&!roles.closed.includes(s.status)&&!roles.notStarted.includes(s.status)&&overlap(ms(s.from),s.to===null?to:ms(s.to),from,to)>0));
  const chosenKeys=new Set(chosen.map(x=>x.c.key));
  const relevant=outcomes.filter(({c})=>chosenKeys.has(c.key) || c.prs.some(p=>p.role==='delivers'&&p.mergedAt!==null&&ms(p.mergedAt)>=from&&ms(p.mergedAt)<to) || (spansByCard.get(c.key)??[]).some(s=>overlap(s.from,s.to,from,to)>0));
  if (capture) capture.relevant=relevant;
  const relevantGaps=relevant.filter(({c})=>c.gaps.includes('session_times_incomplete'));
  if(projectSpend.partial) baseReasons.push('pricing_or_thread_coverage_incomplete');
  const ledgerReasons=[...baseReasons,...(relevantGaps.length?['session_times_incomplete']:[])];
  if(relevantGaps.length && directSpend.usd===0) directSpend.usd=null;
  for(const cost of [projectSpend,directSpend,coordination]) { cost.partial ||= (cost===projectSpend ? baseReasons : ledgerReasons).length>0; if (cost.partial && cost.usd === 0 && !usage.units.some(u => u.hourly ? overlap(u.from,u.to,from,to)>0 : u.from>=from && u.from<to)) cost.usd=null; }
  const done=chosen.filter(x=>x.c.type==='task'&&x.outcome==='done'&&x.close!==null&&x.close>=from&&x.close<to);
  const doneKeys=new Set(done.map(x=>x.c.key));
  const cardRows:Period['cards']=[];
  /** Why a closed task is left out of the average time split, or counted with incomplete data. */
  const timeGaps:string[]=[];
  /** Closed tasks whose work time is unknown or may be incomplete. Pricing has no say in it. */
  const workGaps=new Set<string>();
  /**
   * Splits [start, close) of one task into agent work, owner waits, other pauses and the rest, in that order of precedence.
   * A null split means incomplete turn data with no work measured: the work is unknown, not zero.
   */
  function splitTime(c:Card,spans:S[],start:number,close:number,cycleReasons:string[]) {
    const within=spans.filter(s=>s.to>start&&s.from<close), turns=timing(within,start,close);
    const reasons=[
      ...(turns.missing||within.some(s=>!turnIndex.has(s.threadId))?['turn_times_incomplete']:[]),
      ...(c.gaps.includes('session_times_incomplete')?['session_times_incomplete']:[]),
      ...(within.some(s=>s.from<data.recorded)?['retention_expired']:[]),
    ];
    const work=covered(turns.intervals,start,close);
    if(reasons.length||cycleReasons.length) workGaps.add(c.key);
    if(!work&&reasons.length) return { workMs:null, timeSplit:null, reasons };
    const pauses=(c.pauses??[]).map(p=>({reason:p.reason,from:ms(p.from),to:p.to===null?close:ms(p.to)}));
    const asked=covered([...turns.intervals,...pauses.filter(p=>p.reason==='owner_question')],start,close), stopped=covered([...turns.intervals,...pauses],start,close);
    const length=close-start, ownerWaitMs=asked-work, pauseMs=stopped-asked, otherMs=length-stopped;
    reasons.push(...cycleReasons,...(c.pauses===undefined?['pauses_unavailable']:[]));
    const shares=length?{work:work/length,ownerWait:ownerWaitMs/length,pause:pauseMs/length,other:otherMs/length}:null;
    return { workMs:work, timeSplit:{ownerWaitMs,pauseMs,otherMs,shares,coverage:cov(reasons)}, reasons };
  }
  for(const [index,{c,close,outcome}] of chosen.entries()) {
    if(index%20===0) await yieldLoop();
    const end=close??to, ss=(spansByCard.get(c.key)??[]).filter(s=>s.from<end);
    const startSegment=c.statuses.find((s,i)=>i>0&&s.status!==null&&!roles.closed.includes(s.status)&&!roles.notStarted.includes(s.status)&&(c.statuses[i-1].status===null||roles.notStarted.includes(c.statuses[i-1].status!)));
    const start=startSegment?ms(startSegment.from):null, own=spent(ss,end), tm=timing(ss,-Infinity,end);
    if(ss.some(s=>!turnIndex.has(s.threadId))) tm.missing=true;
    const reasons=c.gaps.filter(g=>g!=='initial_status_unknown'&&g!=='pr_state_unknown'&&g!=='role_unknown');
    if(ss.some(s=>s.from<floor)) reasons.push('retention_expired'); if(tm.missing) reasons.push('turn_times_incomplete'); if(outcome && close===null) reasons.push('close_unknown'); if(start===null) reasons.push('start_unknown');
    own.partial ||= c.gaps.includes('session_times_incomplete')||ss.some(s=>s.from<floor)||usage.reasons.some(r=>r!=='retention_expired');
    const lost=!ss.length&&c.gaps.includes('session_times_incomplete'); if(lost) own.usd=null;
    const historyGaps=c.gaps.includes('status_history_incomplete')?['status_history_incomplete']:[];
    const cycleCoverage=cov([...historyGaps,...(start===null?['start_unknown']:[]),...(outcome&&close===null?['close_unknown']:[])]);
    let workMs=lost||tm.missing&&tm.work===0?null:tm.work, timeSplit:Period['cards'][number]['timeSplit']=null;
    if(doneKeys.has(c.key)) {
      // Without both ends of the cycle there is nothing to split.
      if(start===null||close===null||close<start) { timeGaps.push(...cycleCoverage.reasons,'start_unknown'); workGaps.add(c.key); }
      else { const parts=splitTime(c,ss,start,close,historyGaps); workMs=parts.workMs; timeSplit=parts.timeSplit; timeGaps.push(...parts.reasons); }
    }
    cardRows.push({key:c.key,title:c.title,type:c.type,reviewCount:c.reviews.filter(r=>r.kind==='code'&&ms(r.at)<=(close??to)).length,closedAt:close===null?null:new Date(close).toISOString(),outcome,directCost:own,cycleMs:start!==null&&close!==null?close-start:null,cycleCoverage,workMs,timeSplit,sessionCount:lost?null:new Set(ss.map(s=>s.threadId)).size,coverage:cov([...reasons,...usage.reasons.filter(r=>r!=='retention_expired')])});
  }
  const prs=new Map<string,Pr>(), prTimes=new Map<string,{opened:number;merged:number}>(); let prPartial=false;
  for(const [index,{c,close}] of outcomes.entries()) { if(index%20===0) await yieldLoop(); const merged=c.prs.filter(p=>p.role==='delivers' && p.mergedAt!==null && ms(p.mergedAt)<to); const uncertain=c.gaps.includes('pr_state_unknown') && c.prs.some(p=>p.role==='delivers'); prPartial ||= uncertain && relevant.some(x=>x.c.key===c.key); const inPeriod=merged.filter(p=>ms(p.mergedAt!)>=from); if(!inPeriod.length) continue; const ss=(spansByCard.get(c.key)??[]).filter(s=>s.from<(close??to)), cost=spent(ss,close??to); cost.partial ||= uncertain||c.gaps.includes('session_times_incomplete')||usage.reasons.some(r=>r!=='retention_expired')||ss.some(s=>s.from<floor); if(!ss.length&&c.gaps.includes('session_times_incomplete')) cost.usd=null; for(const p of inPeriod) {
    const id=prId(p.repository,p.number), row:Pr=prs.get(id)??{repository:p.repository,number:p.number,url:p.url,cost:blank(),split:false,partial:false,cards:[],openToMergeMs:null,additions:null,deletions:null,changedFiles:null,buildMs:null,queueMs:null,reruns:null,ciPartial:false};
    add(row.cost,cost,1/merged.length); row.split ||= merged.length>1; row.partial ||= cost.partial;
    if(!row.cards.some(x=>x.key===c.key)) row.cards.push({key:c.key,title:c.title});
    row.additions ??= p.additions??null; row.deletions ??= p.deletions??null; row.changedFiles ??= p.changedFiles??null;
    const opened=p.openedAt?ms(p.openedAt):NaN, at=ms(p.mergedAt!);
    if(!prTimes.has(id)||Number.isNaN(prTimes.get(id)!.opened)) prTimes.set(id,{opened,merged:at});
    prs.set(id,row);
  } }
  for(const [id,row] of prs) {
    const {opened,merged}=prTimes.get(id)!, times=ci.get(id);
    if(merged>=opened) row.openToMergeMs=merged-opened;
    if(!times) continue;
    row.buildMs=times.buildMs; row.queueMs=times.queueMs; row.reruns=times.reruns;
    // Complete only when the history reaches from before the PR opened to after its merge.
    row.ciPartial=times.buildMs!==null&&(times.status!=='complete'||times.stale||!(times.coveredSince!==null&&ms(times.coveredSince)<=opened)||!(times.checkedAt!==null&&ms(times.checkedAt)>=merged));
  }
  const roleGroups=new Map<string,Map<string,S[]>>();
  for(const s of [...allSpans,...managerRoleSpans]) {
    if(overlap(s.from,s.to,from,to)<=0) continue;
    const role=s.role??'unknown', threads=roleGroups.get(role)??new Map<string,S[]>(), owned=threads.get(s.threadId)??[];
    owned.push(s); threads.set(s.threadId,owned); roleGroups.set(role,threads);
  }
  function sessionSample(id:string,spans:S[]) {
    const used=(unitIndex.get(id)??[]).some(u=>u.hourly ? spans.some(s=>overlap(u.from,u.to,Math.max(from,s.from),Math.min(to,s.to))>0) : u.from>=from&&u.from<to&&spans.some(s=>s.from<=u.from&&u.from<s.to));
    if(!used) return null;
    const {cost:own,models}=amount(spans,from,to,id), time=timing(spans,from,to);
    if(!turnIndex.has(id)) time.missing=true;
    return {own,time,models,tokens:tokensOf(own)};
  }
  type Sample = NonNullable<ReturnType<typeof sessionSample>>;
  const rolesRows:Period['roles']=[];
  for(const [role,threads] of roleGroups) {
    const samples:Sample[]=[];
    const cost=blank(); let incomplete=false,index=0;
    for(const [id,spans] of threads) {
      if(++index%100===0) await yieldLoop();
      incomplete ||= spans.some(s=>s.card.gaps.includes('session_times_incomplete'));
      const sample=sessionSample(id,spans);
      if(!sample) continue;
      add(cost,sample.own); samples.push(sample);
    }
    if(!samples.length) continue;
    const partial=usage.reasons.some(r=>r!=='retention_expired')||from<floor||incomplete||samples.some(s=>s.own.partial);
    const timePartial=from<floor||incomplete||samples.some(s=>s.time.missing);
    cost.partial ||= partial;
    rolesRows.push({role,total:cost,share:{value:projectSpend.usd&&cost.usd!==null?cost.usd/projectSpend.usd:null,partial:cost.partial||projectSpend.partial,estimated:cost.estimated||projectSpend.estimated},sessions:samples.length,medianUsd:statOf(samples.flatMap(s=>s.own.usd===null?[]:[s.own.usd]),partial),p90Usd:statOf(samples.flatMap(s=>s.own.usd===null?[]:[s.own.usd]),partial,true),medianWorkMs:statOf(samples.flatMap(s=>s.time.missing&&s.time.work===0?[]:[s.time.work]),timePartial),medianLifetimeMs:statOf(samples.flatMap(s=>s.time.lifetime===null?[]:[s.time.lifetime]),timePartial),medianTokens:statOf(samples.map(s=>s.tokens),partial)});
  }
  const firstReviews=done.flatMap(({c,close})=>{const review=c.reviews.filter(r=>r.kind==='code'&&ms(r.at)<=(close??to)).sort((a,b)=>ms(a.at)-ms(b.at))[0];return review?[{c,review}]:[];});

  const {recorded}=data, unread=usage.reasons.some(r=>r!=='retention_expired');
  let losses:Period['losses']=null; const models:Period['models']=[];
  // A period that ends before the first recorded hour says nothing about losses or models.
  if(to>recorded) {
    /** `since` cuts off spend that is not counted here: what a span did before it need not be recorded. */
    const lacks=(c:Card,spans:S[],since=-Infinity)=>c.gaps.includes('session_times_incomplete')||spans.some(s=>s.to>since&&Math.max(s.from,since)<recorded);
    const canceled=blank(), counted=new Map<string,number>(); canceled.partial=unread;
    for(const {c,close,outcome} of chosen) {
      if(c.type!=='task'||outcome!=='canceled'||close===null||close<from||close>=to) continue;
      const spans=(spansByCard.get(c.key)??[]).filter(s=>s.from<close), {cost}=amount(spans,-Infinity,close);
      canceled.partial ||= cost.partial||lacks(c,spans);
      if(!tokensOf(cost)) continue;
      add(canceled,cost); counted.set(c.key,close);
    }
    if(canceled.partial&&!counted.size) canceled.usd=null;
    let failed:NonNullable<Period['losses']>['failed']=null;
    if(states) {
      const cost=blank(); cost.partial=unread; let sessions=0;
      for(const [threadId,spans] of spansByThread) {
        if(states.missing.has(threadId)) { cost.partial ||= spans.some(s=>overlap(s.from,s.to,from,to)>0); continue; }
        const at=states.failedAt.get(threadId);
        if(at===undefined||at<from||at>=to) continue;
        const last=spans.filter(s=>s.from<at).sort((a,b)=>b.from-a.from)[0];
        if(!last) continue;
        const own=spans.filter(s=>s.card.key===last.card.key&&s.from<to);
        // What the canceled subtotal already holds ends at the card's close.
        const since=counted.get(last.card.key)??-Infinity, {cost:spentOnCard}=amount(own,since,to);
        cost.partial ||= spentOnCard.partial||lacks(last.card,own,since);
        if(!tokensOf(spentOnCard)) continue;
        add(cost,spentOnCard); sessions++;
      }
      if(cost.partial&&!sessions) cost.usd=null;
      failed={cost,sessions};
    }
    losses={canceled:{cost:canceled,cards:counted.size},failed};

    // Which single model wrote a task before its first code review, over the card's whole life.
    const quality=new Map<string,{reviewed:number;approvals:number}>();
    for(const [index,{c,review}] of firstReviews.entries()) {
      if(index%20===0) await yieldLoop();
      const spans=(spansByCard.get(c.key)??[]).filter(s=>s.role==='executor'||s.role==='impl');
      // Another model may have worked before recording began: the only visible one is not proven to be the author.
      if(spans.some(s=>s.from<Math.min(recorded,ms(review.at)))) continue;
      // codex-auto-review is a helper Codex runs itself: nobody chose it for the role.
      const wrote=[...amount(spans,-Infinity,ms(review.at)).models.keys()].filter(m=>m!=='codex-auto-review');
      if(wrote.length!==1) continue;
      const row=quality.get(wrote[0]!)??{reviewed:0,approvals:0};
      row.reviewed++; if(review.verdict==='approve') row.approvals++;
      quality.set(wrote[0]!,row);
    }
    for(const [role,names] of MODEL_ROLES) {
      const threads=new Map<string,S[]>();
      for(const name of names) for(const [id,spans] of roleGroups.get(name)??[]) threads.set(id,[...threads.get(id)??[],...spans]);
      const byModel=new Map<string,Sample[]>(); let incomplete=false,index=0;
      for(const [id,spans] of threads) {
        if(++index%100===0) await yieldLoop();
        incomplete ||= spans.some(s=>s.card.gaps.includes('session_times_incomplete'));
        const sample=sessionSample(id,spans);
        // The session's model is the one with the most tokens in its spans of this role inside the period.
        const main=sample&&[...sample.models].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0]?.[0];
        if(!sample||!main) continue;
        const list=byModel.get(main)??[]; list.push(sample); byModel.set(main,list);
      }
      const executor=role==='executor';
      const rows=unique([...byModel.keys(),...executor?quality.keys():[]]).map(model=>{
        const samples=byModel.get(model)??[], q=quality.get(model)??{reviewed:0,approvals:0};
        const enough=samples.length>=ENOUGH&&(!executor||q.reviewed>=ENOUGH);
        const partial=unread||from<recorded||incomplete||samples.some(s=>s.own.partial);
        const timePartial=from<recorded||incomplete||samples.some(s=>s.time.missing);
        const priced=samples.flatMap(s=>s.own.usd===null?[]:[{usd:s.own.usd,estimated:s.own.estimated}]);
        return {role,model,sessions:samples.length,
          medianUsd:enough?statOf(priced.map(x=>x.usd),partial,false,priced.some(x=>x.estimated)):null,
          medianWorkMs:enough?statOf(samples.flatMap(s=>s.time.missing&&s.time.work===0?[]:[s.time.work]),timePartial):null,
          reviewed:executor?q.reviewed:null,
          firstApprovals:executor&&enough?q.approvals:null,
          firstApprovalFraction:executor&&enough?q.approvals/q.reviewed:null};
      });
      models.push(...rows.sort((a,b)=>b.sessions-a.sessions||a.model.localeCompare(b.model)));
    }
  }
  const missingRoles=relevant.some(({c})=>c.gaps.includes('role_unknown')) || allSpans.some(s=>!s.role&&overlap(s.from,s.to,from,to)>0); const reviewed=firstReviews.map(x=>x.review); const approvals=reviewed.filter(r=>r.verdict==='approve').length;
  const rework=blank(); for(const [index,{c,close}] of relevant.entries()) { if(index%20===0) await yieldLoop(); const reject=c.reviews.filter(r=>r.kind==='code'&&r.verdict==='changes'&&ms(r.at)<(close??to)).sort((a,b)=>ms(a.at)-ms(b.at))[0]; if(reject) add(rework,amount(allSpans.filter(s=>s.card.key===c.key&&(s.role==='executor'||s.role==='impl'||s.role==='review'||s.role==='reviewer')),Math.max(from,ms(reject.at)),Math.min(to,close??to)).cost); }
  const codeRejections=cards.flatMap(c=>c.reviews).filter(r=>r.kind==='code'&&r.verdict==='changes'&&ms(r.at)>=from&&ms(r.at)<to).length;
  const doneRows=cardRows.filter(c=>doneKeys.has(c.key));
  // Every task weighs the same, and all four parts come from the same tasks.
  const splits=doneRows.flatMap(c=>c.timeSplit?.shares?[c.timeSplit.shares]:[]);
  const mean=(part:keyof typeof splits[number])=>splits.reduce((sum,s)=>sum+s[part],0)/splits.length;
  const cardTime:Period['cardTime']={shares:splits.length?{work:mean('work'),ownerWait:mean('ownerWait'),pause:mean('pause'),other:mean('other')}:null,samples:splits.length,coverage:cov(timeGaps)};
  const medianDirectUsd=statOf(doneRows.flatMap(c=>c.directCost.usd===null?[]:[c.directCost.usd]),doneRows.some(c=>c.directCost.partial||c.directCost.usd===null),false,doneRows.some(c=>c.directCost.estimated));
  const medianCycleMs=statOf(doneRows.flatMap(c=>c.cycleMs===null?[]:[c.cycleMs]),doneRows.some(c=>c.cycleCoverage.partial));
  // Only a task with both ends of its cycle has work counted once across its sessions.
  const medianWorkMs=statOf(doneRows.flatMap(c=>c.cycleMs===null||c.workMs===null?[]:[c.workMs]),doneRows.some(c=>workGaps.has(c.key)));
  const medianPrUsd=statOf([...prs.values()].flatMap(p=>p.cost.usd===null?[]:[p.cost.usd]),prPartial||[...prs.values()].some(p=>p.cost.partial||p.cost.usd===null),false,[...prs.values()].some(p=>p.cost.estimated));
  const managerRow=rolesRows.find(r=>r.role==='manager');
  const sortedRoles=rolesRows.filter(r=>r.role!=='unknown'&&r.role!=='manager').sort((a,b)=>(b.total.usd??-1)-(a.total.usd??-1));
  const spendGroups=sortedRoles.slice(0,4).map(r=>({role:r.role,total:r.total,share:r.share}));
  if(managerRow) spendGroups.push({role:managerRow.role,total:managerRow.total,share:managerRow.share});
  if(sortedRoles.length>4) {
    const other=blank(); for(const r of sortedRoles.slice(4)) add(other,r.total);
    spendGroups.push({role:'other',total:other,share:{value:projectSpend.usd&&other.usd!==null?other.usd/projectSpend.usd:null,partial:other.partial||projectSpend.partial,estimated:other.estimated||projectSpend.estimated}});
  }
  const unknown=rolesRows.find(r=>r.role==='unknown'); if(unknown) spendGroups.push({role:unknown.role,total:unknown.total,share:unknown.share});
  spendGroups.push({role:'coordination',total:coordination,share:{value:projectSpend.usd&&coordination.usd!==null?coordination.usd/projectSpend.usd:null,partial:coordination.partial||projectSpend.partial,estimated:coordination.estimated||projectSpend.estimated}});
  const qualityReasons=[...ledgerReasons,...(missingRoles?['role_unknown']:[])]; rework.partial ||= qualityReasons.length>0;
  return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),available:true,coverage:cov([...ledgerReasons,...(missingRoles?['role_unknown']:[])]),projectSpend,directSpend,coordination,doneCards:done.length,fullCostPerDoneCardUsd:done.length&&projectSpend.usd!==null?projectSpend.usd/done.length:null,fullCostCoverage:{...cov([...usage.reasons.filter(r=>r!=='retention_expired'),...(from<floor?['retention_expired']:[]),...(projectSpend.partial?['project_spend_partial']:[])]),estimated:projectSpend.estimated},medianDirectUsd,medianCycleMs,medianWorkMs,medianPrUsd,reworkShare:{value:projectSpend.usd&&rework.usd!==null?rework.usd/projectSpend.usd:null,partial:rework.partial||projectSpend.partial,estimated:rework.estimated||projectSpend.estimated},spendGroups,cards:cardRows,cardTime,prs:[...prs.values()],prSummary:prSummaryOf([...prs.values()],prPartial),prCoverage:cov(prPartial?['pr_state_unknown']:[]),roles:rolesRows,quality:{firstApprovals:approvals,reviewed:reviewed.length,withoutVerdict:done.length-reviewed.length,firstApprovalFraction:reviewed.length?approvals/reviewed.length:null,rework,coverage:cov(qualityReasons)},codeRejections,losses,models};
}
async function history(sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,to:number) {
  const signal=AbortSignal.timeout(15_000); const list=await sdk.plugins.list({signal}); const wb=list.plugins.find(p=>p.id==='work-board'); if(!wb) throw Error('work_board_missing'); if(!wb.enabled) throw Error('work_board_disabled'); const match=/^(\d+)\.(\d+)\.(\d+)(?:$|\+)/.exec(wb.version); if(!match || Number(match[1])===0 && (Number(match[2])<257)) throw Error('work_board_outdated');
    const projects=projectsSchema.parse(await sdk.plugins.callRpc({pluginId:'work-board',method:'listProjects',input:{},outputSchema:projectsSchema,signal})).projects; const p=projects.find(p=>p.id===input.projectId); if(!p) throw Error('tracker_not_found'); if(!p.linkedBbProjectId) throw Error('project_link_missing'); const bbProjectId=p.linkedBbProjectId; const sharedSpendPool=projects.filter(x=>x.linkedBbProjectId===bbProjectId).length>1;
    const cards:Card[]=[]; let managers:Manager[]=[]; let cursor:string|undefined; const seen=new Set<string>(); do { const page=historySchema.parse(await sdk.plugins.callRpc({pluginId:'work-board',method:'deliveryHistory',input:{projectId:input.projectId,from:'1970-01-01T00:00:00.000Z',to:new Date(to).toISOString(),limit:200,...cursor?{cursor}:{}},outputSchema:historySchema,signal})); cards.push(...page.cards); if(!cursor) managers=(page.managers??[]).filter(m=>m.trackerId===input.projectId); if(page.nextCursor && seen.has(page.nextCursor)) throw Error('history_cursor_repeated'); cursor=page.nextCursor??undefined; if(cursor) seen.add(cursor); } while(cursor);
  return {p,bbProjectId,sharedSpendPool,cards,managers};
}
/** Current bb thread states of the card sessions, or null when bb did not answer in time. */
async function threadStates(sdk:PluginBbSdk,cards:Card[],to:number):Promise<ThreadStates|null> {
  const ids=unique(cards.flatMap(c=>c.sessions.filter(s=>s.spans.some(x=>ms(x.from)<to)).map(s=>s.threadId)));
  try {
    const signal=AbortSignal.timeout(15_000), failedAt=new Map<string,number>(), missing=new Set(ids);
    for(let i=0;i<ids.length;i+=200) {
      // Without `archived` the list holds archived threads too.
      for(const thread of await sdk.threads.list({threadIds:ids.slice(i,i+200),includeHidden:true,limit:200,signal})) {
        missing.delete(thread.id);
        // For a failed thread this is the time of the change to `error`; a turn end does not date it.
        if(thread.status==='error') failedAt.set(thread.id,thread.latestAttentionAt);
      }
    }
    return {failedAt,missing};
  } catch { return null; }
}
export async function economics(db:Database,sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,o:Options,earlier?:{from:number;to:number}) {
  const from=ms(input.from),to=ms(input.to); if(to>o.now) throw new Error('The reporting window must have elapsed');
  const {from:previousFrom,to:previousTo}=earlier??{from:from-(to-from),to:from}, currentEmpty=(reason:string)=>unavailable(from,to,reason), previousEmpty=(reason:string)=>unavailable(previousFrom,previousTo,reason);
  let current:Period,previous:Period,bbProjectId:string|null=null,sharedSpendPool:boolean|null=null;
  try { const resolved=await history(sdk,input,to); const {p,cards,managers}=resolved; bbProjectId=resolved.bbProjectId; sharedSpendPool=resolved.sharedSpendPool;
    const states=await threadStates(sdk,cards,to);
    const ci=await ciTimes(sdk,cards,[{from,to},{from:previousFrom,to:previousTo}]);
    let data:Data|undefined;
    try { data=await loadData(db,cards,managers,bbProjectId,previousFrom,to,o); } catch { /* Retry each window independently. */ }
    try { current=await period(cards,managers,p,from,to,o,data??await loadData(db,cards,managers,bbProjectId,from,to,o),states,ci); } catch { current=currentEmpty('usage_read_failed'); }
    try { previous=await period(cards,managers,p,previousFrom,previousTo,o,data??await loadData(db,cards,managers,bbProjectId,previousFrom,previousTo,o),states,ci); } catch { previous=previousEmpty('usage_read_failed'); }
  } catch(e) { const reason=e instanceof Error && /^(work_board_|tracker_not_found|project_link_missing|history_cursor_repeated)/.test(e.message)?e.message:'work_board_incompatible_or_history_failed'; current=currentEmpty(reason);previous=previousEmpty(reason); }
  const diff=(a:number|null|undefined,b:number|null|undefined)=>a==null||b==null?null:a-b;
  const change=(a:number|null,b:number|null)=>a===null||b===null||b===0?null:(a-b)/b;
  const comparison={full:change(current.fullCostPerDoneCardUsd,previous.fullCostPerDoneCardUsd),direct:change(current.medianDirectUsd.value,previous.medianDirectUsd.value),cycle:change(current.medianCycleMs.value,previous.medianCycleMs.value),quality:diff(current.quality.firstApprovalFraction,previous.quality.firstApprovalFraction),closed:change(current.doneCards,previous.doneCards),pr:change(current.medianPrUsd.value,previous.medianPrUsd.value)};
  return {version:1 as const,comparison,trackerId:input.projectId,bbProjectId,sharedSpendPool,priceVersion:PRICE_TABLE_VERSION,current,previous,differencesCoverage:{...cov([...current.coverage.reasons,...previous.coverage.reasons,...(current.projectSpend?.partial||previous.projectSpend?.partial?['project_spend_partial']:[])]),estimated:!!(current.projectSpend?.estimated||previous.projectSpend?.estimated)},differences:{projectSpendUsd:diff(current.projectSpend?.usd,previous.projectSpend?.usd),directSpendUsd:diff(current.directSpend?.usd,previous.directSpend?.usd),coordinationUsd:diff(current.coordination?.usd,previous.coordination?.usd),doneCards:diff(current.doneCards,previous.doneCards),fullCostPerDoneCardUsd:diff(current.fullCostPerDoneCardUsd,previous.fullCostPerDoneCardUsd),firstApprovalFraction:diff(current.quality.firstApprovalFraction,previous.quality.firstApprovalFraction),reworkUsd:diff(current.quality.rework?.usd,previous.quality.rework?.usd)}};
}

/** Past periods for the trend window, newest first, from the second one back: the page itself holds the current and the previous one. */
export async function trend(db:Database,sdk:PluginBbSdk,input:{projectId:string;range:Range;to:string},o:Options) {
  const to=ms(input.to); if(to>o.now) throw new Error('The reporting window must have elapsed');
  const current=rangeBounds(input.range,to), floor=floorOf(o), windows:{from:number;to:number}[]=[];
  for(let k=2;k<=7;k++) { const past=shiftWindow(current,input.range,k); if(past.to<=floor) break; windows.push(past); }
  if(!windows.length) return {periods:[]};
  const {p,bbProjectId,cards,managers}=await history(sdk,{projectId:input.projectId,from:input.to,to:input.to},to);
  const data=await loadData(db,cards,managers,bbProjectId,windows.at(-1)!.from,windows[0]!.to,o);
  // One walk hands each window the units that touch it. A card's whole-life cost still reads the full index by session.
  const byWindow=windows.map(():Unit[]=>[]); let unitNo=0;
  for(const u of data.usage.units) {
    if(++unitNo%2000===0) await yieldLoop();
    // The windows never overlap and go back in time: halving finds how many of them end after the unit starts.
    let ends=0, past=windows.length;
    while(ends<past) { const mid=(ends+past)>>1; if(windows[mid]!.to>u.from) ends=mid+1; else past=mid; }
    // The oldest of those is the only one a point can be in. A billed hour goes on to newer windows while it outlasts one.
    for(let i=ends-1;i>=0;i--) {
      const w=windows[i]!;
      if(u.hourly?overlap(u.from,u.to,w.from,w.to)>0:u.from>=w.from) byWindow[i]!.push(u);
      if(!u.hourly||w.to>=u.to) break;
    }
  }
  const periods=[];
  for(const [i,past] of windows.entries()) { const full=await period(cards,managers,p,past.from,past.to,o,{...data,usage:{...data.usage,units:byWindow[i]!}},null,new Map()); periods.push(trendPeriodSchema.parse({...full,prCount:full.prs.length})); }
  return {periods};
}

/** Export the same priced ledger and allocation used by the report. */
export async function exportDelivery(db:Database,sdk:PluginBbSdk,input:z.infer<typeof deliveryInput>,o:Options) {
  const from=ms(input.from), to=ms(input.to);
  if(to>o.now) throw new Error('The reporting window must have elapsed');
  const {p,bbProjectId,sharedSpendPool,cards,managers}=await history(sdk,input,to);
  const data=await loadData(db,cards,managers,bbProjectId,from,to,o);
  const capture:{relevant:{c:Card;outcome:string|null}[]}={relevant:[]};
  const report=await period(cards,managers,p,from,to,o,data,await threadStates(sdk,cards,to),await ciTimes(sdk,cards,[{from,to}]),capture);
  if(!report.available) throw new Error(report.coverage.reasons.join(', '));
  const reportCards=new Map(report.cards.map(c=>[c.key,c]));
  const cardRows=capture.relevant.map(({c,outcome}):ExportCard=>({key:c.key,type:c.type,outcome,gaps:c.gaps,reviews:c.reviews.filter(r=>ms(r.at)<to),economics:reportCards.has(c.key) ? (({title:_title,...row})=>row)(reportCards.get(c.key)!) : null}));
  const sessionRows=new Map<string,ExportSession>();
  for(const {c} of capture.relevant) for(const s of c.sessions) {
    const spans=s.spans.flatMap(x=>{const a=Math.max(from,ms(x.from)),b=Math.min(to,x.to===null?to:ms(x.to));return a<b?[{from:new Date(a).toISOString(),to:new Date(b).toISOString()}]:[];});
    if(!spans.length && s.spans.length) continue;
    const key=JSON.stringify([c.key,s.threadId,s.role]);
    const row=sessionRows.get(key)??{cardKey:c.key,threadId:s.threadId,role:s.role,spans:[]};
    row.spans.push(...spans); sessionRows.set(key,row);
  }
  const sessions=[...sessionRows.values()];
  const prs=report.prs.map(({url:_url,cards:linked,...row}):ExportPr=>({...row,cardKeys:linked.map(c=>c.key)}));
  const spend=data.usage.units.flatMap((u):ExportSpend[]=>{
    const a=u.hourly?Math.max(u.from,from):u.from,b=u.hourly?Math.min(u.to,to):u.to;
    if(u.hourly?a>=b:a<from||a>=to) return [];
    return [{threadId:u.threadId,from:a,to:b,hourly:u.hourly,cost:fraction(u.cost,u.hourly?(b-a)/(u.to-u.from):1)}];
  });
  const manifest:ExportManifest={version:1,trackerId:input.projectId,bbProjectId,sharedSpendPool,priceVersion:PRICE_TABLE_VERSION,from:report.from,to:report.to,coverage:report.coverage,cardTime:report.cardTime,prSummary:report.prSummary,prCoverage:report.prCoverage,losses:report.losses,models:report.models};
  return {manifest,cards:cardRows,sessions,managers,prs,spend};
}
