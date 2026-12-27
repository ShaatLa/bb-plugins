import { useRef, useState, type ReactNode } from 'react';
import type { z } from 'zod';
import type { periodSchema } from '../delivery-contract';
import { experimental_useRpcQuery as useQuery } from '@get-bb/plugin-sdk/app';
import { rpcContract, type Range } from '../contract';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { useIsCompactViewport } from './ui/hooks/use-compact-viewport';
import { WARN } from './limits';
import { asTrendPeriod, change, changeText, METRICS, valueText, type Metric, type TrendPeriod } from './unit-series';
import { GOOD, UnitTrend } from './unit-trend';
import { Card, Hint, Muted, SkeletonBlock, SkeletonLine } from './shared';
import { Skeleton } from './ui/skeleton';
import { useT, UNIT_WORDS } from './i18n';
import { fmtSpan, fmtTokens, fmtUsd, fmtPercent, fmtInt } from './format';
import { seriesColor } from './colors';
import { cn } from '../lib/utils';

const ALL='__all__';
type Period=z.infer<typeof periodSchema>;
type ModelRows=Period['models'];
type Mark=(text:string,partial:boolean)=>ReactNode;
const TIME_PARTS=[['work',seriesColor(1)],['ownerWait',seriesColor(4)],['pause',seriesColor(3)],['other','var(--border)']] as const;
const CELL='whitespace-nowrap border-t border-border px-3 py-2 text-right tabular-nums', TH='whitespace-nowrap px-3 py-1 text-right text-xs font-normal text-muted-foreground';
// The blocks of the report and its skeleton are laid out with the same classes.
const STACK='space-y-4', TILES='flex flex-wrap gap-3', TILE='flex min-w-0 flex-[1_1_10rem] flex-col items-start rounded-lg border border-border bg-card p-2';
const TITLE='mb-3 text-sm font-semibold', BAR='flex h-6 overflow-hidden rounded', FOOT='mt-3 border-t border-border pt-3 text-sm';
const TIME_LEGEND='mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4', SPEND_LEGEND='mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3', LOSS_GRID='grid gap-x-7 gap-y-3 md:grid-cols-2';
const HEADING=`${TITLE} w-fit cursor-help border-b border-dotted`;
const taskHref=(key:string)=>`/plugins/work-board/work-board/task/${encodeURIComponent(key)}`;
export function UnitProjectSelect({project,onProjectChange}:{project:string;onProjectChange:(project:string)=>void}) {
 const t=useT(), w=UNIT_WORDS[t.lang];
 const q=useQuery({contract:rpcContract,method:'delivery.projects',input:{}});
 if(q.error) return <Muted>{w.unavailable} {w.expensesWork}</Muted>;
 if(!q.data) return <SkeletonBlock rows={1}/>;
 return <Select value={project} onValueChange={onProjectChange}><SelectTrigger aria-label={w.select} className="w-auto min-w-40"><SelectValue /></SelectTrigger><SelectContent><SelectItem value={ALL}>{w.choose}</SelectItem>{q.data.projects.map(p=><SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent></Select>;
}
export function UnitEconomics({range,project}:{range:Range;project:string}) {
 const t=useT(), w=UNIT_WORDS[t.lang];
 return project===ALL?<Card><Muted>{w.choose}</Muted></Card>:<Report project={project} range={range}/>;
}

/** One number with its previous value; a click opens its trend window. */
function Tile({metric,label,hint,project,range,timeZone,current,previous}:{metric:Metric;label:string;hint:string;project:string;range:Range;timeZone:string;current:TrendPeriod;previous:TrendPeriod}) {
 const t=useT(), w=UNIT_WORDS[t.lang], compact=useIsCompactViewport();
 const [open,setOpen]=useState(false), content=useRef<HTMLDivElement>(null);
 const now=metric.read(current), before=metric.read(previous), moved=change(metric,now,before);
 return <Popover open={open} onOpenChange={setOpen}>
  <Hint text={`${hint} ${w.previous}`}><PopoverTrigger asChild><button type="button" className={cn(TILE,'cursor-pointer text-left text-card-foreground hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-expanded:border-ring')}>
   <span className="w-fit cursor-help border-b border-dotted text-xs text-muted-foreground">{label}</span>
   <span className="text-2xl font-semibold tabular-nums">{now.word?'—':valueText(metric,now,w,t)}</span>
   {now.incomplete&&<span className="text-xs text-muted-foreground">{w.incomplete}</span>}
   <span className="text-xs text-muted-foreground">{moved&&<><span style={moved.good?GOOD:undefined}>{changeText(metric,moved.delta,w.pp,t)}</span> · </>}{w.was} {valueText(metric,before,w,t)}{before.sub&&` (${before.sub})`}</span>
   {now.sub&&<span className="text-xs text-muted-foreground">{now.sub}</span>}
   {now.word&&<span className="text-xs text-muted-foreground">{w[now.word]}</span>}
  </button></PopoverTrigger></Hint>
  {/* The window itself takes the focus: the first column would take it otherwise, and a focused column is selected. */}
  <PopoverContent ref={content} autoFocusRef={content} tabIndex={-1} align="start" collisionPadding={8} aria-label={label} mobileTitle={label}
   className={compact?'text-[13px]':'max-h-[var(--radix-popover-content-available-height)] w-[23rem] max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border-border/50 bg-background px-2.5 py-1.5 text-xs text-foreground shadow-xl'}>
   <UnitTrend open={open} metric={metric} title={label} hint={hint} projectId={project} range={range} timeZone={timeZone} current={current} previous={previous}/>
  </PopoverContent>
 </Popover>;
}

type Loss={cost:{usd:number|null;partial:boolean;estimated:boolean};count:number};
/** One loss amount with what it covers and the previous period. `now` is null when bb did not answer. */
function LossAmount({label,hint,now,before,unit,none,missing,range}:{label:string;hint:string;now:Loss|null|undefined;before:Loss|null|undefined;unit:'losses.cards'|'losses.sessions';none:string;missing:string;range:Range}) {
 const t=useT(), w=UNIT_WORDS[t.lang];
 const money=(x:Loss['cost'])=>`${x.partial?'≥ ':x.estimated?'~ ':''}${fmtUsd(x.usd!,t)}`;
 // An unpriced amount still has a known number of cards or sessions.
 const unpriced=(x:Loss)=>x.count?`${w.incomplete}. ${t(unit,{n:x.count})}`:w.incomplete;
 const earlier=before&&before.cost.usd!==null?`${w.earlier[range]} ${money(before.cost)} ${w.and} ${fmtInt(before.count,t)}`:before?.count?`${w.earlier[range]}: —. ${unpriced(before)}`:`${w.earlier[range]}: ${w.noData}`;
 return <div className="min-w-0">
  <Hint text={hint}><span tabIndex={0} className="cursor-help border-b border-dotted text-xs text-muted-foreground">{label}</span></Hint>
  <div className="text-xl font-semibold tabular-nums">{!now||now.cost.usd===null?'—':money(now.cost)}</div>
  {!now?<p className="text-xs" style={{color:WARN}}>{missing}</p>:<Muted>{now.cost.usd===null?unpriced(now):now.count===0?none:t(unit,{n:now.count})}. {earlier}</Muted>}
 </div>;
}

/** Price is never shown without the session count and, for the executor, the quality next to it. */
function Models({rows,roleName,mark,fmt}:{rows:ModelRows;roleName:(id:string)=>string;mark:(text:string,partial:boolean)=>ReactNode;fmt:(n:number|null,kind?:'money'|'time'|'percent'|'number',partial?:boolean,estimated?:boolean)=>string}) {
 const t=useT(), w=UNIT_WORDS[t.lang];
 const cell='whitespace-nowrap border-t border-border px-3 py-2 text-right tabular-nums', th='whitespace-nowrap px-3 py-1 text-right text-xs font-normal text-muted-foreground';
 return <Card><h2 className="text-sm font-semibold">{w.models}</h2>
  {rows.length===0?<><p className="mt-2 text-sm font-medium">{w.nothing}</p><Muted>{w.nothingHint}</Muted></>:<>
  <p className="mb-3 mt-1 text-xs text-muted-foreground">{w.notDirect}</p>
  <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cn(th,'text-left')}>{w.model}</th><th className={th}>{w.sessions}</th><th className={th}><Hint text={w.firstReviewHint}><span tabIndex={0} className="cursor-help border-b border-dotted">{w.quality}</span></Hint></th><th className={th}>{w.median}</th><th className={th}>{w.work}</th></tr></thead>
  {[...new Set(rows.map(r=>r.role))].map(role=><tbody key={role}><tr><th colSpan={5} scope="rowgroup" className="border-t border-border bg-muted px-3 py-1.5 text-left font-medium">{roleName(role)}</th></tr>
   {rows.filter(r=>r.role===role).map(r=><tr key={r.model}><td className={cn(cell,'text-left')}>{r.model}</td><td className={cell}>{fmt(r.sessions)}</td>
    {!r.medianUsd?<td colSpan={3} className={cn(cell,'whitespace-normal text-left text-muted-foreground')}>{w.notEnough}</td>:<>
     <td className={cell}>{r.role==='executor'?`${fmt(r.firstApprovalFraction,'percent')} (${fmt(r.firstApprovals)} ${w.of} ${fmt(r.reviewed)})`:<span className="text-xs text-muted-foreground">{w.notMeasured}</span>}</td>
     <td className={cell}>{mark(fmt(r.medianUsd.value,'money',false,r.medianUsd.estimated),r.medianUsd.partial)}</td>
     <td className={cell}>{mark(fmt(r.medianWorkMs?.value??null,'time'),!!r.medianWorkMs?.partial)}</td></>}
   </tr>)}
  </tbody>)}
  </table></div>
  <p className="mt-2 text-xs text-muted-foreground">{w.modelsFoot}</p></>}
 </Card>;
}

/** The waits and work durations: zero is a known zero, unlike a span under a minute or a missing value. */
const duration=(n:number|null,t:ReturnType<typeof useT>)=>n===null?'—':n===0?'0':fmtSpan(n,t);

/** Where the cycle of a closed task went, as the average share of each part. */
function CardTime({current,previous,range,mark}:{current:Period;previous:Pick<Period,'cardTime'>;range:Range;mark:Mark}) {
 const t=useT(), w=UNIT_WORDS[t.lang];
 const {shares,coverage}=current.cardTime, before=previous.cardTime.shares;
 return <Card><Hint text={w.cardTimeHint}><h2 tabIndex={0} className={HEADING}>{w.cardTime}</h2></Hint>
  {!shares?<Muted>{current.doneCards===0?w.noClosed:w.noData}</Muted>:<>
   <div className={cn(BAR,'gap-0.5')}>{TIME_PARTS.map(([part,color])=><div key={part} data-part={part} style={{flex:shares[part],background:color}} title={`${w.parts[part]}: ${fmtPercent(shares[part],t)}`}/>)}</div>
   <div className={TIME_LEGEND}>{TIME_PARTS.map(([part,color])=><div key={part} data-testid={`time-${part}`} className="flex justify-between gap-3 text-sm"><span className="flex items-center gap-2"><span aria-hidden className="inline-block size-2.5 rounded-sm" style={{background:color}}/><Hint text={w.partHints[part]}><span tabIndex={0} className="cursor-help border-b border-dotted">{w.parts[part]}</span></Hint></span><span className="tabular-nums">{mark(fmtPercent(shares[part],t),coverage.partial)}</span></div>)}</div>
   <div className={FOOT} data-testid="work-share">{w.agentsWork} <b>{mark(fmtPercent(shares.work,t),coverage.partial)}</b> {w.ofTaskTime}{before?<>, {w.earlier[range].toLowerCase()} {w.itWas} {mark(fmtPercent(before.work,t),previous.cardTime.coverage.partial)}</>:<>. {w.earlier[range]}: {w.noData}</>}.</div>
  </>}
  {coverage.partial&&<p className="mt-2 text-xs text-muted-foreground">{w.cardTimePartial}</p>}
 </Card>;
}

/** PRs merged in the period: medians on top, one row for each PR below. */
function PrPath({period,mark}:{period:Period;mark:Mark}) {
 const t=useT(), w=UNIT_WORDS[t.lang], [limit,setLimit]=useState(20);
 const {prs,prSummary:s}=period;
 if(!prs.length) return null;
 const rows=[...prs].sort((a,b)=>(b.openToMergeMs??-1)-(a.openToMergeMs??-1));
 const count=(n:number|null)=>n===null?'—':fmtInt(n,t);
 const size=(r:Period['prs'][number])=>[r.additions===null||r.deletions===null?null:`+${fmtInt(r.additions,t)} −${fmtInt(r.deletions,t)}`,r.changedFiles===null?null:t('pr.files',{n:r.changedFiles})].filter(Boolean).join(' · ')||'—';
 const number=(label:ReactNode,value:ReactNode,sub:ReactNode,id:string)=><div data-testid={id} className="min-w-0"><div className="text-xs text-muted-foreground">{label}</div><div className="text-lg font-semibold tabular-nums">{value}</div>{sub&&<div className="text-xs text-muted-foreground">{sub}</div>}</div>;
 const hint=(text:string,label:string)=><Hint text={text}><span tabIndex={0} className="cursor-help border-b border-dotted">{label}</span></Hint>;
 return <Card><Hint text={w.prPathHint}><h2 tabIndex={0} className={HEADING}>{w.prPath}</h2></Hint>
  <div className="mb-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
   {number(w.openToMerge,mark(duration(s.openToMergeMs.value,t),s.openToMergeMs.partial),null,'pr-open')}
   {number(w.size,mark(s.changedLines.value===null?'—':t('pr.lines',{n:s.changedLines.value}),s.changedLines.partial),s.changedFiles.value===null?null:mark(t('pr.files',{n:s.changedFiles.value}),s.changedFiles.partial),'pr-size')}
   {s.buildMs.value===null?number(hint(w.ciHint,w.ciBuilds),w.noData,w.noCiHint,'pr-ci'):number(hint(w.ciHint,w.ciBuilds),mark(duration(s.buildMs.value,t),s.buildMs.partial),s.queueMs.value===null?null:mark(w.ciWaited.replace('{x}',duration(s.queueMs.value,t)),s.queueMs.partial),'pr-ci')}
   {number(w.ciReruns,mark(count(s.reruns.total),s.reruns.partial),s.reruns.prs===null?null:w.rerunsIn.replace('{k}',fmtInt(s.reruns.prs,t)).replace('{n}',fmtInt(s.merged,t)),'pr-reruns')}
  </div>
  <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cn(TH,'text-left')}>PR</th>{[w.openToMerge,w.size,w.ciBuilds,w.ciReruns,w.cost].map(x=><th key={x} className={TH}>{x}</th>)}</tr></thead>
   <tbody>{rows.slice(0,limit).map(r=><tr key={`${r.repository}#${r.number}`}><td className={cn(CELL,'whitespace-normal text-left')}><a className="hover:underline" href={r.url} target="_blank" rel="noreferrer" title={r.repository}>#{r.number}</a>{r.cards.map(c=><a key={c.key} className="ml-2 hover:underline" href={taskHref(c.key)}><span className="text-muted-foreground">{c.key}</span> {c.title}</a>)}</td>
    <td className={CELL}>{duration(r.openToMergeMs,t)}</td><td className={CELL}>{size(r)}</td><td className={CELL}>{mark(duration(r.buildMs,t),r.ciPartial)}</td><td className={CELL}>{mark(count(r.reruns),r.ciPartial)}</td>
    <td className={CELL}>{r.cost.usd===null?'—':`${r.cost.partial?'≥ ':r.cost.estimated?'~ ':''}${fmtUsd(r.cost.usd,t)}`}</td></tr>)}</tbody>
  </table>{rows.length>limit&&<Button variant="ghost" onClick={()=>setLimit(limit+20)}>{w.more} {rows.length-limit}</Button>}</div>
  <p className="mt-2 text-xs text-muted-foreground">{w.prFoot}</p>
 </Card>;
}

/** The height of a table does not matter, only that its card stands where the loaded one does. */
function TableSkeleton() {
 return <Card><SkeletonLine className={TITLE} width="w-40"/>{[0,1,2,3,4].map(i=><SkeletonLine key={i} className="border-t border-border px-3 py-2 text-sm" width="w-full"/>)}</Card>;
}

/** The summary line under a bar wraps to a second line on a narrow screen. */
function FootSkeleton() {
 return <div className={FOOT}><SkeletonLine width="w-72"/><SkeletonLine className="sm:hidden" width="w-48"/></div>;
}

/** The blocks that the report always shows, in their order; notes, the PR tile and the PR path come and go with the data. */
function ReportSkeleton() {
 return <div className={STACK} aria-busy="true" data-testid="skeleton">
  <div className={TILES}>{METRICS.filter(m=>m.id!=='pr').map(m=><div key={m.id} className={TILE}>
   <SkeletonLine className="text-xs"/><SkeletonLine className="text-2xl" width="w-20"/><SkeletonLine className="text-xs" width="w-28"/>
   {m.id==='quality'&&<SkeletonLine className="text-xs" width="w-12"/>}
  </div>)}</div>
  <Card><SkeletonLine className={TITLE} width="w-48"/><Skeleton className={BAR}/>
   <div className={TIME_LEGEND}>{TIME_PARTS.map(([part])=><SkeletonLine key={part} className="text-sm" width="w-32"/>)}</div>
   <FootSkeleton/></Card>
  <Card><SkeletonLine className={TITLE} width="w-48"/><Skeleton className={BAR}/>
   <div className={SPEND_LEGEND}>{[0,1,2,3,4,5,6].map(i=><SkeletonLine key={i} className="text-sm" width="w-48"/>)}</div>
   <FootSkeleton/></Card>
  <Card><SkeletonLine className={TITLE} width="w-24"/><div className={LOSS_GRID}>{[0,1].map(i=><div key={i} className="min-w-0">
   <SkeletonLine width="w-32"/><SkeletonLine className="text-xl" width="w-20"/><SkeletonLine className="text-xs" width="w-64"/>
  </div>)}</div></Card>
  <TableSkeleton/><TableSkeleton/><TableSkeleton/>
 </div>;
}

function Report({project,range}:{project:string;range:Range}) {
 const t=useT(), w=UNIT_WORDS[t.lang], [sort,setSort]=useState<'cost'|'duration'>('cost'), [limit,setLimit]=useState(20);
 const q=useQuery({contract:rpcContract,method:'delivery.page',input:{projectId:project,range}});
 if(q.error) return <Card><Muted>{w.unavailable} {w.expensesWork}</Muted></Card>;
 if(!q.data) return <ReportSkeleton/>;
 const {current:c,previous:p,timeZone}=q.data;
 if(!c.available) return <Card><Muted>{c.coverage.reasons.includes('project_link_missing')?w.noLink:c.coverage.reasons.includes('retention_expired')?w.noRetained:c.coverage.reasons.includes('usage_read_failed')?w.readFailed:c.coverage.reasons.includes('tracker_not_found')?w.trackerMissing:`${w.unavailable} ${w.expensesWork}`}</Muted></Card>;
 const fmt=(n:number|null,kind:'money'|'time'|'percent'|'number'|'tokens'='number',partial=false,estimated=false,sum=false)=>n===null?'—':`${partial&&sum?'≥ ':estimated?'~ ':''}${kind==='money'?fmtUsd(n,t):kind==='time'?fmtSpan(n,t):kind==='percent'?fmtPercent(n,t):kind==='tokens'?fmtTokens(n,t):fmtInt(n,t)}`;
 const roleName=(id:string)=>id==='unknown'?w.unknown:id==='other'?w.other:id==='coordination'?w.coordination:(w.rolesMap as Record<string,string>)[id]??id;
 const mark=(text:string,partial:boolean)=><>{text}{partial&&<Hint text={w.incomplete}><span tabIndex={0} aria-label={w.incomplete} className="ml-0.5 cursor-help text-xs text-muted-foreground">*</span></Hint>}</>;

 type Stat=typeof c.medianDirectUsd;
 const value=(s:Stat,kind:'money'|'time')=>s.samples<5?'—':fmt(s.value,kind,s.partial,s.estimated);
 const cur=asTrendPeriod(c);
 const metrics=METRICS.filter(m=>m.id!=='pr'||c.prs.length>0||p.prCount>0);
 const hints:Record<Metric['id'],string>={full:w.fullHint,direct:w.directHint,cycle:`${w.cycleHint} ${w.work}: ${value(c.medianWorkMs,'time')}`,quality:w.qualityHint,closed:w.closedHint,pr:w.prHint};

 const rows=c.cards.filter(x=>x.type==='task'&&x.outcome==='done'&&x.closedAt!==null&&x.closedAt>=c.from&&x.closedAt<c.to).sort((a,b)=>(sort==='cost'?(b.directCost.usd??-1)-(a.directCost.usd??-1):(b.cycleMs??-1)-(a.cycleMs??-1)));
 const roles=[...c.roles].sort((a,b)=>(b.total.usd??-1)-(a.total.usd??-1));
 const pieces=c.spendGroups.map((x,i)=>({...x,name:roleName(x.role),color:x.role==='unknown'?'var(--border)':x.role==='coordination'?'light-dark(#0891b2, #22d3ee)':seriesColor(i+1)}));

 const canceled=(x:Pick<Period,'losses'>)=>x.losses&&{cost:x.losses.canceled.cost,count:x.losses.canceled.cards};
 const failed=(x:Pick<Period,'losses'>)=>x.losses?.failed&&{cost:x.losses.failed.cost,count:x.losses.failed.sessions};

 const cell=CELL, th=TH;
 const wait=(r:Period['cards'][number],n:number|undefined)=>mark(duration(n??null,t),!!r.timeSplit?.coverage.partial);
 return <div className={STACK}>
 {(c.projectSpend?.partial)&&<Muted>{w.partial}</Muted>}{c.projectSpend?.estimated&&<Muted>{w.estimated}</Muted>}
 {/* The key closes an open window when the project or the range changes. */}
 <div key={`${project}:${range}`} className={TILES}>
 {metrics.map(m=><Tile key={m.id} metric={m} label={w[m.id]} hint={hints[m.id]} project={project} range={range} timeZone={timeZone} current={cur} previous={p}/>)}
 </div>
 <CardTime current={c} previous={p} range={range} mark={mark}/>
 <Card><h2 className={TITLE}>{w.spend}: {fmt(c.projectSpend?.usd??null,'money',c.projectSpend?.partial,c.projectSpend?.estimated,true)}</h2><div className={BAR}>{pieces.map(x=><div key={x.role} style={{flex:Math.max(0,x.total.usd??0),background:x.color}} title={x.name}/>)}</div><div className={SPEND_LEGEND}>{pieces.map(x=><div key={x.role} className="flex justify-between gap-3 text-sm"><span className="flex items-center gap-2"><span aria-hidden className="inline-block size-2.5 rounded-sm" style={{background:x.color}} />{x.role==='coordination'?<Hint text={w.coordHint}><span tabIndex={0} className="border-b border-dotted">{x.name}</span></Hint>:x.name}</span><span>{fmt(x.total.usd,'money',x.total.partial,x.total.estimated,true)} · {mark(fmt(x.share.value,'percent'),x.share.partial)}</span></div>)}</div><div className={FOOT}><Hint text={w.reworkHint}><span tabIndex={0} className="border-b border-dotted">{w.rework}</span></Hint>: {fmt(c.quality.rework?.usd??null,'money',c.quality.rework?.partial,c.quality.rework?.estimated,true)} · {mark(fmt(c.reworkShare.value,'percent'),c.reworkShare.partial)}; {w.previous}: {p.codeRejections?<>{fmt(p.quality.rework?.usd??null,'money',p.quality.rework?.partial,p.quality.rework?.estimated,true)} · {mark(fmt(p.reworkShare.value,'percent'),p.reworkShare.partial)}</>:w.noData}</div></Card>
 <Card><h2 className={TITLE}>{w.losses}</h2><div className={LOSS_GRID}>
  <LossAmount range={range} label={w.canceledCards} hint={w.canceledHint} unit="losses.cards" none={w.noCanceled} missing={w.noData} now={canceled(c)} before={canceled(p)}/>
  <LossAmount range={range} label={w.failedSessions} hint={w.failedHint} unit="losses.sessions" none={w.noFailed} missing={w.noStates} now={failed(c)} before={failed(p)}/>
 </div></Card>
 <Card><Hint text={w.roleHint}><h2 tabIndex={0} className={HEADING}>{w.roles}</h2></Hint><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{[w.role,w.sessions,w.total,w.median,w.p90,w.work,w.lifetime,w.tokens].map((x,i)=><th key={x} className={cn(th,i===0&&'text-left')}>{x}</th>)}</tr></thead><tbody>{roles.map(r=><tr key={r.role}><td className={cn(cell,'text-left')}>{roleName(r.role)}</td><td className={cell}>{fmt(r.sessions)}</td><td className={cell}>{fmt(r.total.usd,'money',r.total.partial,r.total.estimated,true)}</td><td className={cell}>{mark(fmt(r.medianUsd.value,'money'),r.medianUsd.partial)}</td><td className={cell}>{mark(fmt(r.p90Usd.value,'money'),r.p90Usd.partial)}</td><td className={cell}>{mark(fmt(r.medianWorkMs.value,'time'),r.medianWorkMs.partial)}</td><td className={cell}>{mark(fmt(r.medianLifetimeMs.value,'time'),r.medianLifetimeMs.partial)}</td><td className={cell}>{mark(fmt(r.medianTokens.value,'tokens'),r.medianTokens.partial)}</td></tr>)}</tbody></table></div></Card>
 <Models rows={c.models} roleName={roleName} mark={mark} fmt={fmt}/>
 <PrPath key={`pr:${project}:${range}`} period={c} mark={mark}/>
 <Card><Hint text={w.cardsHint}><h2 tabIndex={0} className={HEADING}>{w.cards}</h2></Hint>{rows.length===0?<Muted>{w.empty}</Muted>:<div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cn(th,'text-left')}>{w.card}</th>{(['cost','duration'] as const).map(x=><th key={x} className={th}><button onClick={()=>setSort(x)}>{w[x]}{sort===x?' ↓':''}</button></th>)}{[w.workColumn,w.parts.ownerWait,w.parts.pause,w.parts.other,w.sessions,w.reviews].map(x=><th className={th} key={x}>{x}</th>)}</tr></thead><tbody>{rows.slice(0,limit).map(r=><tr key={r.key}><td className={cn(cell,'whitespace-normal text-left')}><a className="hover:underline" href={taskHref(r.key)}><span className="text-muted-foreground">{r.key}</span> {r.title}</a></td><td className={cell}>{fmt(r.directCost.usd,'money',r.directCost.partial,r.directCost.estimated,true)}</td><td className={cell}>{mark(fmt(r.cycleMs,'time'),r.cycleCoverage.partial)}</td><td className={cell}>{mark(duration(r.workMs,t),(r.timeSplit??r).coverage.partial)}</td><td className={cell}>{wait(r,r.timeSplit?.ownerWaitMs)}</td><td className={cell}>{wait(r,r.timeSplit?.pauseMs)}</td><td className={cell}>{wait(r,r.timeSplit?.otherMs)}</td><td className={cell}>{fmt(r.sessionCount)}</td><td className={cell}>{fmt(r.reviewCount)}</td></tr>)}</tbody></table>{rows.length>limit&&<Button variant="ghost" onClick={()=>setLimit(limit+20)}>{w.more} {rows.length-limit}</Button>}</div>}</Card>
 </div>;
}
