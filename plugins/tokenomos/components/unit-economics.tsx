import { useRef, useState } from 'react';
import { experimental_useRpcQuery as useQuery } from '@get-bb/plugin-sdk/app';
import { rpcContract, type Range } from '../contract';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { useIsCompactViewport } from './ui/hooks/use-compact-viewport';
import { asTrendPeriod, change, changeText, METRICS, valueText, type Metric, type TrendPeriod } from './unit-series';
import { GOOD, UnitTrend } from './unit-trend';
import { Card, Hint, Muted, SkeletonBlock } from './shared';
import { useT, UNIT_WORDS } from './i18n';
import { fmtSpan, fmtTokens, fmtUsd, fmtPercent, fmtInt } from './format';
import { seriesColor } from './colors';
import { cn } from '../lib/utils';

const ALL='__all__';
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
  <Hint text={`${hint} ${w.previous}`}><PopoverTrigger asChild><button type="button" className="flex min-w-0 flex-[1_1_10rem] cursor-pointer flex-col items-start rounded-lg border border-border bg-card p-2 text-left text-card-foreground hover:bg-muted/45 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring aria-expanded:border-ring">
   <span className="w-fit cursor-help border-b border-dotted text-xs text-muted-foreground">{label}</span>
   <span className="text-2xl font-semibold tabular-nums">{now.word?'—':valueText(metric,now,w,t)}</span>
   {now.incomplete&&<span className="text-xs text-muted-foreground">{w.incomplete}</span>}
   <span className="text-xs text-muted-foreground">{moved&&<><span style={moved.good?GOOD:undefined}>{changeText(metric,moved.delta,w.pp,t)}</span> · </>}{w.was} {valueText(metric,before,w,t)}</span>
   {now.sub&&<span className="text-xs text-muted-foreground">{now.sub}</span>}
   {now.word&&<span className="text-xs text-muted-foreground">{w[now.word]}</span>}
  </button></PopoverTrigger></Hint>
  {/* The window itself takes the focus: the first column would take it otherwise, and a focused column is selected. */}
  <PopoverContent ref={content} autoFocusRef={content} tabIndex={-1} align="start" collisionPadding={8} aria-label={label} mobileTitle={label}
   className={compact?'text-[13px]':'w-[23rem] max-w-[calc(100vw-16px)] rounded-lg border-border/50 bg-background px-2.5 py-1.5 text-xs text-foreground shadow-xl'}>
   <UnitTrend open={open} metric={metric} title={label} hint={hint} projectId={project} range={range} timeZone={timeZone} current={current} previous={previous}/>
  </PopoverContent>
 </Popover>;
}

function Report({project,range}:{project:string;range:Range}) {
 const t=useT(), w=UNIT_WORDS[t.lang], [sort,setSort]=useState<'cost'|'duration'>('cost'), [limit,setLimit]=useState(20);
 const q=useQuery({contract:rpcContract,method:'delivery.page',input:{projectId:project,range}});
 if(q.error) return <Card><Muted>{w.unavailable} {w.expensesWork}</Muted></Card>;
 if(!q.data) return <SkeletonBlock rows={5}/>;
 const {current:c,previous:p,timeZone}=q.data;
 if(!c.available) return <Card><Muted>{c.coverage.reasons.includes('project_link_missing')?w.noLink:c.coverage.reasons.includes('retention_expired')?w.noRetained:c.coverage.reasons.includes('usage_read_failed')?w.readFailed:c.coverage.reasons.includes('tracker_not_found')?w.trackerMissing:`${w.unavailable} ${w.expensesWork}`}</Muted></Card>;
 const fmt=(n:number|null,kind:'money'|'time'|'percent'|'number'|'tokens'='number',partial=false,estimated=false,sum=false)=>n===null?'—':`${partial&&sum?'≥ ':estimated?'~ ':''}${kind==='money'?fmtUsd(n,t):kind==='time'?fmtSpan(n,t):kind==='percent'?fmtPercent(n,t):kind==='tokens'?fmtTokens(n,t):fmtInt(n,t)}`;
 const roleName=(id:string)=>id==='unknown'?w.unknown:id==='other'?w.other:id==='coordination'?w.coordination:(w.rolesMap as Record<string,string>)[id]??id;
 const mark=(text:string,partial:boolean)=><>{text}{partial&&<Hint text={w.incomplete}><span tabIndex={0} aria-label={w.incomplete} className="ml-0.5 cursor-help text-xs text-muted-foreground">*</span></Hint>}</>;

 type Stat=typeof c.medianDirectUsd;
 const value=(s:Stat,kind:'money'|'time')=>s.samples<5?'—':fmt(s.value,kind,s.partial,s.estimated);
 const cur=asTrendPeriod(c), prev=asTrendPeriod(p);
 const metrics=METRICS.filter(m=>m.id!=='pr'||c.prs.length>0||p.prs.length>0);
 const hints:Record<Metric['id'],string>={full:w.fullHint,direct:w.directHint,cycle:`${w.cycleHint} ${w.work}: ${value(c.medianWorkMs,'time')}`,quality:w.qualityHint,closed:w.closedHint,pr:w.prHint};

 const rows=c.cards.filter(x=>x.type==='task'&&x.outcome==='done'&&x.closedAt!==null&&x.closedAt>=c.from&&x.closedAt<c.to).sort((a,b)=>(sort==='cost'?(b.directCost.usd??-1)-(a.directCost.usd??-1):(b.cycleMs??-1)-(a.cycleMs??-1)));
 const roles=[...c.roles].sort((a,b)=>(b.total.usd??-1)-(a.total.usd??-1));
 const pieces=c.spendGroups.map((x,i)=>({...x,name:roleName(x.role),color:x.role==='unknown'?'var(--border)':x.role==='coordination'?'light-dark(#0891b2, #22d3ee)':seriesColor(i+1)}));

 const cell='whitespace-nowrap border-t border-border px-3 py-2 text-right tabular-nums'; const th='whitespace-nowrap px-3 py-1 text-right text-xs font-normal text-muted-foreground';
 return <div className="space-y-4">
 {(c.projectSpend?.partial)&&<Muted>{w.partial}</Muted>}{c.projectSpend?.estimated&&<Muted>{w.estimated}</Muted>}
 {/* The key closes an open window when the project or the range changes. */}
 <div key={`${project}:${range}`} className="flex flex-wrap gap-3">
 {metrics.map(m=><Tile key={m.id} metric={m} label={w[m.id]} hint={hints[m.id]} project={project} range={range} timeZone={timeZone} current={cur} previous={prev}/>)}
 </div>
 <Card><h2 className="mb-3 text-sm font-semibold">{w.spend}: {fmt(c.projectSpend?.usd??null,'money',c.projectSpend?.partial,c.projectSpend?.estimated,true)}</h2><div className="flex h-6 overflow-hidden rounded">{pieces.map(x=><div key={x.role} style={{flex:Math.max(0,x.total.usd??0),background:x.color}} title={x.name}/>)}</div><div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{pieces.map(x=><div key={x.role} className="flex justify-between gap-3 text-sm"><span className="flex items-center gap-2"><span aria-hidden className="inline-block size-2.5 rounded-sm" style={{background:x.color}} />{x.role==='coordination'?<Hint text={w.coordHint}><span tabIndex={0} className="border-b border-dotted">{x.name}</span></Hint>:x.name}</span><span>{fmt(x.total.usd,'money',x.total.partial,x.total.estimated,true)} · {mark(fmt(x.share.value,'percent'),x.share.partial)}</span></div>)}</div><div className="mt-3 border-t border-border pt-3 text-sm"><Hint text={w.reworkHint}><span tabIndex={0} className="border-b border-dotted">{w.rework}</span></Hint>: {fmt(c.quality.rework?.usd??null,'money',c.quality.rework?.partial,c.quality.rework?.estimated,true)} · {mark(fmt(c.reworkShare.value,'percent'),c.reworkShare.partial)}; {w.previous}: {fmt(p.quality.rework?.usd??null,'money',p.quality.rework?.partial,p.quality.rework?.estimated,true)} · {mark(fmt(p.reworkShare.value,'percent'),p.reworkShare.partial)}</div></Card>
 <Card><Hint text={w.roleHint}><h2 tabIndex={0} className="mb-3 w-fit cursor-help border-b border-dotted text-sm font-semibold">{w.roles}</h2></Hint><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{[w.role,w.sessions,w.total,w.median,w.p90,w.work,w.lifetime,w.tokens].map((x,i)=><th key={x} className={cn(th,i===0&&'text-left')}>{x}</th>)}</tr></thead><tbody>{roles.map(r=><tr key={r.role}><td className={cn(cell,'text-left')}>{roleName(r.role)}</td><td className={cell}>{fmt(r.sessions)}</td><td className={cell}>{fmt(r.total.usd,'money',r.total.partial,r.total.estimated,true)}</td><td className={cell}>{mark(fmt(r.medianUsd.value,'money'),r.medianUsd.partial)}</td><td className={cell}>{mark(fmt(r.p90Usd.value,'money'),r.p90Usd.partial)}</td><td className={cell}>{mark(fmt(r.medianWorkMs.value,'time'),r.medianWorkMs.partial)}</td><td className={cell}>{mark(fmt(r.medianLifetimeMs.value,'time'),r.medianLifetimeMs.partial)}</td><td className={cell}>{mark(fmt(r.medianTokens.value,'tokens'),r.medianTokens.partial)}</td></tr>)}</tbody></table></div></Card>
 <Card><Hint text={w.cardsHint}><h2 tabIndex={0} className="mb-3 w-fit cursor-help border-b border-dotted text-sm font-semibold">{w.cards}</h2></Hint>{rows.length===0?<Muted>{w.empty}</Muted>:<div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cn(th,'text-left')}>{w.card}</th>{(['cost','duration'] as const).map(x=><th key={x} className={th}><button onClick={()=>setSort(x)}>{w[x]}{sort===x?' ↓':''}</button></th>)}{[w.work,w.sessions,w.reviews].map(x=><th className={th} key={x}>{x}</th>)}</tr></thead><tbody>{rows.slice(0,limit).map(r=><tr key={r.key}><td className={cn(cell,'whitespace-normal text-left')}><a className="hover:underline" href={`/plugins/work-board/work-board/task/${encodeURIComponent(r.key)}`}><span className="text-muted-foreground">{r.key}</span> {r.title}</a></td><td className={cell}>{fmt(r.directCost.usd,'money',r.directCost.partial,r.directCost.estimated,true)}</td><td className={cell}>{mark(fmt(r.cycleMs,'time'),r.cycleCoverage.partial)}</td><td className={cell}>{mark(fmt(r.workMs,'time'),r.coverage.partial)}</td><td className={cell}>{fmt(r.sessionCount)}</td><td className={cell}>{fmt(r.reviewCount)}</td></tr>)}</tbody></table>{rows.length>limit&&<Button variant="ghost" onClick={()=>setLimit(limit+20)}>{w.more} {rows.length-limit}</Button>}</div>}</Card>
 </div>;
}
