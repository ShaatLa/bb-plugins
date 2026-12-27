import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { MIGRATIONS } from './store/schema.js';
import { economics, exportDelivery, trend } from './delivery.js';
import { registerRpc } from './rpc.js';
import { registerCli } from './cli.js';
import { historySchema, trendPeriodSchema } from './delivery-contract.js';
import { deliveryBrief } from './brief.js';

const D=86_400_000, now=Date.parse('2026-12-24T00:00:00Z'), iso=(n:number)=>new Date(n).toISOString();
const settings={now,rawRetentionDays:30,overrides:{'claude-sonnet-5-5':{input:2}}};
const c={key:'EXA-1',title:'Example',type:'task',closedAt:iso(now-D/2),outcome:'done',statuses:[{status:'todo',from:iso(now-3*D),to:iso(now-2*D)},{status:'planning',from:iso(now-2*D),to:iso(now-D/2)},{status:'done',from:iso(now-D/2),to:null}],sessions:[{threadId:'thr_a',role:'executor',spans:[{from:iso(now-2*D),to:iso(now-D/2)}]}],reviews:[{kind:'plan',verdict:'approve',at:iso(now-2*D)},{kind:'code',verdict:'changes',at:iso(now-D*1.5)}],prs:[{repository:'owner/repo',number:1,url:'https://example.com/1',role:'delivers',state:'merged',mergedAt:iso(now-D/4)},{repository:'owner/repo',number:2,url:'https://example.com/2',role:'delivers',state:'merged',mergedAt:iso(now-D/4)}],gaps:['initial_status_unknown']};
function fixture() { const db=new Database(':memory:'); for(const sql of MIGRATIONS) db.exec(sql); db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({processedThreads:1,totalThreads:1,done:true,startedAt:now}));
  const insert=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)");
  insert.run('before',now-D*1.75,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000); insert.run('during',now-D*.75,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000); insert.run('coord',now-D*.25,'','proj_example','claude-code','claude-sonnet-5-5',1_000_000); insert.run('other',now-D*.25,'','proj_other','claude-code','claude-sonnet-5-5',1_000_000);
  db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)').run('thr_a','turn',now-D*1.75,now-D*.75);
  return db;
}
const project={id:'tracker',linkedBbProjectId:'proj_example',statuses:['todo','planning','done','canceled'].map(id=>({id}))};
function sdk(extra:Record<string,unknown>={}) { return {plugins:{list:async()=>({plugins:[{id:'work-board',enabled:true,version:'0.257.0'}]}),callRpc:async({method,input}:{method:string;input:{cursor?:string}})=>method==='listProjects'?{projects:[project]}:input.cursor?{cards:[c],nextCursor:null}:{cards:[],nextCursor:'page2'},...extra}} as never; }
const input={projectId:'tracker',from:iso(now-D),to:iso(now)};
describe('delivery economics',()=>{
  it('paginates, attributes project and whole-card spend, splits PRs, and excludes pre-window rework',async()=>{ const db=fixture(); try {const r=await economics(db,sdk(),input,settings); expect(r.current.available).toBe(true); expect(r.current.projectSpend?.usd).toBe(4); expect(r.current.directSpend?.usd).toBe(2); expect(r.current.coordination?.usd).toBe(2); expect(r.current.cards[0]).toMatchObject({cycleMs:D*1.5,sessionCount:1,directCost:{usd:4},coverage:{partial:false}}); expect(r.current.prs.map(p=>p.cost.usd)).toEqual([2,2]); expect(r.current.quality).toMatchObject({reviewed:1,firstApprovals:0,rework:{usd:2}}); expect(r.current.roles[0]).toMatchObject({role:'executor',total:{usd:2}}); expect(r.previous.projectSpend?.usd).toBe(2); expect(r.current.fullCostPerDoneCardUsd).toBe(4); } finally {db.close();} });
  it('counts the rejections of a window apart from the rework spent in it',async()=>{ const db=fixture(); try {
    const card={...c,reviews:[{kind:'code',verdict:'changes',at:iso(now-D*2.5)}],prs:[]};
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}};
    const r=await economics(db,sdk(source),input,settings);
    expect(r.previous.quality.rework?.usd).toBe(2); expect(r.previous.codeRejections).toBe(0);
    const earlier=await economics(db,sdk(source),{...input,from:iso(now-3*D),to:iso(now-2*D)},settings);
    expect(earlier.current.codeRejections).toBe(1);
  } finally {db.close();} });
  it('allocates an older billed hour across a period edge and two owned spans',async()=>{ const db=fixture(); try {
    db.exec('DELETE FROM usage_raw; DELETE FROM turns'); const hour=now-40*D; db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_a',1,1_000_000);
    const a={...c,key:'EXA-2',closedAt:null,outcome:null,statuses:[{status:'todo',from:iso(hour-D),to:iso(hour-1000)},{status:'planning',from:iso(hour-1000),to:null}],sessions:[{threadId:'thr_a',role:'executor',spans:[{from:iso(hour),to:iso(hour+900_000)}]}],prs:[],reviews:[]};
    const b={...a,key:'EXA-3',sessions:[{threadId:'thr_a',role:'review',spans:[{from:iso(hour+900_000),to:iso(hour+2_700_000)}]}]};
    const source={plugins:{list:async()=>({plugins:[{id:'work-board',enabled:true,version:'0.257.0'}]}),callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[a,b],nextCursor:null}}} as never;
    const r=await economics(db,source,{projectId:'tracker',from:iso(hour+1_800_000),to:iso(hour+3_600_000)},settings);
    expect(r.current.projectSpend?.usd).toBeCloseTo(1); expect(r.current.directSpend?.usd).toBeCloseTo(.5); expect(r.current.coordination?.usd).toBeCloseTo(.5); expect(r.previous.directSpend?.usd).toBeCloseTo(1); expect(r.current.projectSpend?.estimated).toBe(true);
  } finally {db.close();} });
  it('calculates usage older than 400 days despite a legacy retention setting',async()=>{const db=fixture();try {
    const hour=now-501*D; db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_a',1,1_000_000);
    const r=await economics(db,sdk(),{projectId:'tracker',from:iso(hour),to:iso(hour+D)},settings);
    expect(r.current.available).toBe(true);expect(r.current.projectSpend?.usd).toBe(2);expect(r.current.coverage.reasons).not.toContain('retention_expired');
  }finally{db.close();}});
  it('preserves unknown for missing, old, or broken Work Board',async()=>{ const db=fixture();try { for(const extra of [{list:async()=>({plugins:[]})},{list:async()=>({plugins:[{id:'work-board',enabled:true,version:'0.256.0'}]})},{callRpc:async()=>{throw Error('offline');}}]) {const r=await economics(db,sdk(extra),input,settings);expect(r.current.available).toBe(false);expect(r.current.projectSpend).toBeNull();expect(r.previous.projectSpend).toBeNull();} } finally {db.close();} });
  it('does not turn a failed later history page into an empty result',async()=>{const db=fixture();try {const other={callRpc:async({method,input}:{method:string;input:{cursor?:string}})=>{if(method==='listProjects') return {projects:[project]};if(input.cursor) throw Error('page failed');return {cards:[c],nextCursor:'page2'};}};const r=await economics(db,sdk(other),input,settings);expect(r.current.projectSpend).toBeNull();expect(r.previous.projectSpend).toBeNull();}finally{db.close();}});
  it('marks missing turn endpoints and unknown ownership',async()=>{const db=fixture();try {db.prepare('UPDATE turns SET completed_at=0').run();const incomplete={...c,gaps:['initial_status_unknown','session_times_incomplete']};const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[incomplete],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);expect(r.current.cards[0].workMs).toBeNull();expect(r.current.cards[0].coverage.reasons).toContain('turn_times_incomplete');expect(r.current.directSpend?.partial).toBe(true);}finally{db.close();}});
  it('includes impl and reviewer costs after rejection and ignores related PR links',async()=>{const db=fixture();try {
    db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('review',now-D*.6,'thr_review','proj_example','claude-code','claude-sonnet-5-5',500_000);
    const card={...c,sessions:[{...c.sessions[0],role:'impl'},{threadId:'thr_review',role:'reviewer',spans:[{from:iso(now-D),to:iso(now-D*.5)}]}],prs:[c.prs[0],{...c.prs[1],role:'related'}, {...c.prs[1],number:3,role:'design'}]};
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}}; const r=await economics(db,sdk(source),input,settings);
    expect(r.current.quality.rework?.usd).toBe(3); expect(r.current.prs).toHaveLength(1);expect(r.current.prs[0]).toMatchObject({number:1,split:false,cost:{usd:5}});
  }finally{db.close();}});
  it('ignores historical gaps outside the selected period and clips future sessions',async()=>{const db=fixture();try {
    const old={...c,key:'EXA-2',closedAt:iso(now-10*D),statuses:[{status:'todo',from:iso(now-20*D),to:iso(now-19*D)},{status:'planning',from:iso(now-19*D),to:iso(now-10*D)},{status:'done',from:iso(now-10*D),to:null}],sessions:[],prs:[],gaps:['session_times_incomplete','role_unknown','pr_state_unknown']};
    const card={...c,closedAt:null,outcome:null,statuses:[c.statuses[0],{status:'planning',from:iso(now-2*D),to:null}],sessions:[...c.sessions,{threadId:'thr_future',role:'impl',spans:[{from:iso(now+D),to:null}]}]};
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card,old],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);
    expect(r.current.cards[0].sessionCount).toBe(1);expect(r.current.cards[0].coverage.partial).toBe(false);expect(r.current.coverage.partial).toBe(false);expect(r.current.prCoverage.partial).toBe(false);expect(r.previous.coverage.partial).toBe(false);
  }finally{db.close();}});
  it('excludes canceled cards, epics and reopened cards from Done and counts separately linked children once',async()=>{const db=fixture();try {
    const closed={...c,prs:[]}; const canceled={...closed,key:'EXA-2',outcome:'canceled',statuses:[...c.statuses.slice(0,2),{...c.statuses[2],status:'canceled'}],sessions:[]};
    const epic={...closed,key:'EXA-3',type:'epic',sessions:[]}; const reopened={...closed,key:'EXA-4',closedAt:null,outcome:null,statuses:[...c.statuses.slice(0,2),{...c.statuses[2],to:iso(now-D*.25)},{status:'planning',from:iso(now-D*.25),to:null}],sessions:[]};
    const child={threadId:'thr_child',role:'impl',spans:[{from:iso(now-D*.9),to:iso(now-D*.5)}]};closed.sessions=[...closed.sessions,child];db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('child',now-D*.6,'thr_child','proj_example','claude-code','claude-sonnet-5-5',500_000);
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[closed,canceled,epic,reopened],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);
    expect(r.current.doneCards).toBe(1);expect(r.current.cards.find(x=>x.key==='EXA-1')?.sessionCount).toBe(2);expect(r.current.directSpend?.usd).toBe(3);expect(r.current.projectSpend?.usd).toBe(5); expect(r.current.cards.find(x=>x.key==='EXA-4')?.outcome).toBeNull();
  }finally{db.close();}});
  it('combines disjoint card spans per session and calculates role quantiles',async()=>{const db=fixture();try {
    const insert=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)");insert.run('b',now-D*.7,'thr_b','proj_example','claude-code','claude-sonnet-5-5',2_000_000);insert.run('c',now-D*.7,'thr_c','proj_example','claude-code','claude-sonnet-5-5',3_000_000);
    for(const id of ['thr_b','thr_c']) db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)').run(id,'turn',now-D*.9,now-D*.6);
    const card={...c,sessions:[c.sessions[0],...['thr_b','thr_c'].map(threadId=>({threadId,role:'executor',spans:[{from:iso(now-D*.9),to:iso(now-D*.5)}]}))]};
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);const role=r.current.roles.find(x=>x.role==='executor')!;
    expect(role.sessions).toBe(3); expect(role.total.usd).toBe(12);expect(role.medianUsd).toMatchObject({value:4,samples:3});expect(role.p90Usd.value).toBe(4);expect(role.medianWorkMs.value).toBe(D*.3);
  }finally{db.close();}});
  it('allocates a shared session to different cards without counting its child twice',async()=>{const db=fixture();try {
    const earlier={...c,key:'EXA-2',closedAt:iso(now-D*1.1),statuses:[{status:'todo',from:iso(now-3*D),to:iso(now-2*D)},{status:'planning',from:iso(now-2*D),to:iso(now-D*1.1)},{status:'done',from:iso(now-D*1.1),to:null}],sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(now-2*D),to:iso(now-D*1.1)}]}],prs:[]};
    const later={...c,key:'EXA-1',sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(now-D),to:iso(now-D*.5)}]},{threadId:'thr_child',role:'review',spans:[{from:iso(now-D*.9),to:iso(now-D*.5)}]}],prs:[]};
    db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('child',now-D*.6,'thr_child','proj_example','claude-code','claude-sonnet-5-5',500_000);
    const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[earlier,later],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);
    expect(r.current.directSpend?.usd).toBe(3);expect(r.previous.directSpend?.usd).toBe(2);expect(r.current.cards.find(x=>x.key==='EXA-1')?.directCost.usd).toBe(3);expect(r.current.cards.find(x=>x.key==='EXA-1')?.sessionCount).toBe(2);expect(r.previous.cards.find(x=>x.key==='EXA-2')?.directCost.usd).toBe(2);
  }finally{db.close();}});
  it('marks empty backfill as unknown across old windows',async()=>{const db=fixture();try {
    db.exec('DELETE FROM usage_raw; DELETE FROM cursor');const r=await economics(db,sdk(),input,settings);expect(r.current.projectSpend).toMatchObject({usd:null,partial:true});expect(r.current.coverage.reasons).toContain('backfill_incomplete');
    const edge=await economics(db,sdk(),{projectId:'tracker',from:iso(now-199*D),to:iso(now-198*D)},settings);expect(edge.current.available).toBe(true);expect(edge.previous.available).toBe(true);
    const earlier=await economics(db,sdk(),{projectId:'tracker',from:iso(now-200*D),to:iso(now-199*D)},settings);expect(earlier.current.available).toBe(true);expect(earlier.previous.available).toBe(true);expect(earlier.differences.projectSpendUsd).toBeNull();
  }finally{db.close();}});
  it('reports a clean push-only period with no fabricated PR price',async()=>{const db=fixture();try {const card={...c,prs:[]};const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);expect(r.current.prs).toEqual([]);expect(r.current.prCoverage.partial).toBe(false);}finally{db.close();}});
  it('keeps unpriced coordination unknown and marks fully lost card sessions',async()=>{const db=fixture();try {
    db.exec('DELETE FROM usage_raw');db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('unknown',now-D*.25,'','proj_example','claude-code','unpriced',1_000_000);
    const lost={...c,sessions:[{threadId:'thr_missing',role:'impl',spans:[]}],gaps:['session_times_incomplete']}; const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[lost],nextCursor:null}};const r=await economics(db,sdk(source),input,settings);
    expect(r.current.coordination?.usd).toBeNull();expect(r.current.cards[0]).toMatchObject({directCost:{usd:null,partial:true},workMs:null,sessionCount:null});expect(r.current.prs[0].cost.usd).toBeNull();expect(r.current.fullCostCoverage.partial).toBe(true);expect(r.differencesCoverage.partial).toBe(true);
  }finally{db.close();}});
  it('yields to other work while processing a normal set of cards',async()=>{const db=fixture();try {let progressed=false;const cards=Array.from({length:60},(_,i)=>({...c,key:`EXA-${i+1}`}));const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}};setImmediate(()=>{progressed=true;});const result=await economics(db,sdk(source),input,settings);expect(progressed).toBe(true);expect(result.current.cards).toHaveLength(60);}finally{db.close();}});
  it('gives plugin callers and CLI the same result',async()=>{ const fake=createFakePluginHost({pluginId:'tokenomos',sdk:sdk()});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});registerCli(fake.bb,registerRpc(fake.bb,db,configured));try {const result=await fake.harness.behavior.callRpc('delivery.economics.v1',input,{experimental_caller:{kind:'plugin',pluginId:'other'}});const cli=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.from,'--to',input.to,'--json']);expect(JSON.parse(cli.stdout)).toEqual(result);const reversed=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.to,'--to',input.from,'--json']);expect(reversed.exitCode).not.toBe(0);}finally{await fake.harness.lifecycle.dispose();} });
});

describe('delivery-economics --brief',()=>{
  it('names the most expensive task and the largest role growth in one short answer',async()=>{
    // Raw usage ages out by the clock, so it stands at the fixture's time.
    const clock=vi.spyOn(Date,'now').mockReturnValue(now);
    const title='HIDDEN_TITLE';
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[{...c,title}],nextCursor:null}});
    const fake=createFakePluginHost({pluginId:'tokenomos',sdk:source});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
    db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({processedThreads:1,totalThreads:1,done:true,startedAt:now}));
    const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
    for(const [key,at,millions] of [['before',now-D*1.75,1],['during',now-D*.75,3]] as const) insert.run(key,at,'thr_a','proj_example','claude-code','claude-sonnet-5-5',millions*1_000_000);
    const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
    registerCli(fake.bb,registerRpc(fake.bb,db,configured));
    try {
      const args=['delivery-economics','--project','tracker','--from',input.from,'--to',input.to];
      const full=JSON.parse((await fake.harness.behavior.runCli([...args,'--json'])).stdout);
      const short=await fake.harness.behavior.runCli([...args,'--brief']);
      expect(short.exitCode).toBe(0);
      expect((await fake.harness.behavior.runCli([...args,'--brief','--json'])).stdout).toBe(short.stdout);
      expect(Buffer.byteLength(short.stdout)).toBeLessThanOrEqual(1024);
      expect(short.stdout).not.toContain(title);
      const view=JSON.parse(short.stdout);
      expect(view).toMatchObject({trackerId:'tracker',priceVersion:full.priceVersion,sharedSpendPool:false,
        current:{from:full.current.from,to:full.current.to,available:true},previous:{from:full.previous.from,to:full.previous.to,available:true},
        tasks:{count:1,unpriced:0,highestKnownWholeTask:{key:'EXA-1',cost:{usd:full.current.cards[0].directCost.usd}}},
        roleComparison:{omittedRoles:[],largestKnownIncrease:{role:'executor',deltaUsd:4,previous:{usd:2},current:{usd:6},sessions:[1,1]}}});
      expect(view.current.coverage).toEqual(full.current.coverage);
    } finally {await fake.harness.lifecycle.dispose();clock.mockRestore();}
  });
  it('keeps gaps explicit: absent role, unknown price, zero, no growth and an unavailable period',async()=>{
    const db=fixture();
    try {
      const r=await economics(db,sdk(),input,settings);
      const task=r.current.cards[0]!, role=r.current.roles[0]!;
      const cost=(usd:number|null)=>({...role.total,usd,partial:usd===null});
      const costed=(name:string,usd:number|null)=>({...role,role:name,total:cost(usd)});
      const data={...r,
        current:{...r.current,cards:[{...task,key:'EXA-1',directCost:cost(null)},{...task,key:'EXA-2',directCost:cost(0)},{...task,key:'EXA-3',type:'epic' as const,directCost:cost(9)}],roles:[costed('review',4),costed('lead',3),costed('new',5),costed('idle',0)]},
        previous:{...r.previous,roles:[costed('review',null),costed('lead',4),costed('old',1),costed('idle',0)]}};
      const view=deliveryBrief(data);
      expect(view.tasks).toMatchObject({count:2,unpriced:1,highestKnownWholeTask:{key:'EXA-2',cost:{usd:0}}});
      expect(view.roleComparison).toMatchObject({partial:true,largestKnownIncrease:null});
      expect([...view.roleComparison!.omittedRoles].sort()).toEqual(['new','old','review']);
      expect(deliveryBrief({...data,previous:{...data.previous,available:false}})).toMatchObject({previous:{available:false},tasks:{count:2},roleComparison:null});
      expect(deliveryBrief({...data,current:{...data.current,available:false}})).toMatchObject({tasks:null,roleComparison:null});
    } finally {db.close();}
  });
});

it('exports allowlisted rows through the CLI and runs the bundled example', async()=>{
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const marker='FORBIDDEN_PAYLOAD_MARKER';
  const card={...c,title:marker,reviews:[...c.reviews,{kind:'code',verdict:'approve',at:iso(now-D*.75),text:marker},{kind:'code',verdict:'changes',at:iso(now-D*.7),comment:marker},{kind:'code',verdict:'approve',at:iso(now),text:marker}],sessions:[{...c.sessions[0],message:marker}],prs:c.prs.map(p=>({...p,comment:marker}))};
  const other={...card,key:'EXA-2',sessions:[],prs:[card.prs[0]],reviews:[]};
  const source=sdk({callRpc:async({method,input:args}:{method:string;input:{cursor?:string}})=>method==='listProjects'?{projects:[project]}:args.cursor?{cards:[other],nextCursor:null}:{cards:[card],nextCursor:'two'}});
  const fake=createFakePluginHost({pluginId:'tokenomos',sdk:source});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
  db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({processedThreads:1,totalThreads:1,done:true,startedAt:now}));
  const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
  insert.run('card',now-D*.75,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  insert.run('coord',now-D*.25,'thr_coord','proj_example','claude-code','unknown-model',1_000_000);
  insert.run('edge',now,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured));
  const dir=await mkdtemp(join(tmpdir(),'tokenomos-export-'));const out=join(dir,'export');
  try {
    const args=['delivery-export','--project','tracker','--from',input.from,'--to',input.to,'--out',out];
    const result=await fake.harness.behavior.runCli(args);expect(result.exitCode).toBe(0);expect(result.stdout).toBe(out);
    const files=['manifest.json','cards.jsonl','sessions.jsonl','prs.jsonl','spend.jsonl','types.d.ts','example.mts'];
    const content=Object.fromEntries(await Promise.all(files.map(async name=>[name,await readFile(join(out,name),'utf8')])));
    for(const text of Object.values(content)) expect(text).not.toContain(marker);
    const rows=(name:string)=>content[name].trim().split('\n').filter(Boolean).map((line:string)=>JSON.parse(line));
    const cards=rows('cards.jsonl'),sessions=rows('sessions.jsonl'),prs=rows('prs.jsonl'),spend=rows('spend.jsonl');
    expect(cards).toHaveLength(2);expect(cards[0].reviews.filter((r:{kind:string})=>r.kind==='code')).toHaveLength(3);
    expect(Object.keys(cards[0]).sort()).toEqual(['economics','gaps','key','outcome','reviews','type']);
    expect(Object.keys(sessions[0]).sort()).toEqual(['cardKey','role','spans','threadId']);
    expect(Object.keys(prs[0]).sort()).toEqual(['additions','buildMs','cardKeys','changedFiles','ciPartial','cost','deletions','number','openToMergeMs','partial','queueMs','repository','reruns','split']);
    expect(Object.keys(spend[0]).sort()).toEqual(['cost','from','hourly','threadId','to']);
    expect(prs.find((p:{number:number})=>p.number===1).cardKeys).toEqual(['EXA-1','EXA-2']);
    expect(spend).toHaveLength(2);expect(spend.find((u:{threadId:string})=>u.threadId==='thr_coord').cost.usd).toBeNull();
    const report=JSON.parse((await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.from,'--to',input.to,'--json'])).stdout);
    expect(cards[0].economics.directCost).toEqual(report.current.cards[0].directCost);
    expect(prs[0].cost).toEqual(report.current.prs[0].cost);
    expect(JSON.parse(content['manifest.json']).coverage).toEqual(report.current.coverage);
    // The example must run under a parent project of either module type.
    await writeFile(join(dir,'package.json'),'{"type":"commonjs"}');
    const summary=JSON.parse(execFileSync(process.execPath,['--experimental-strip-types',join(out,'example.mts')],{encoding:'utf8'}));expect(summary.cards).toHaveLength(1);
    await writeFile(join(out,'sentinel'),'preserve');expect((await fake.harness.behavior.runCli(args)).exitCode).not.toBe(0);expect(await readFile(join(out,'sentinel'),'utf8')).toBe('preserve');
  } finally {await fake.harness.lifecycle.dispose();await rm(dir,{recursive:true,force:true});}
});

it('keeps the generated export files current',()=>{
  execFileSync(process.execPath,[fileURLToPath(new URL('./scripts/export-artifacts.mjs',import.meta.url)),'--check'],{stdio:'pipe'});
});

it('exports clipped hourly units and preserves unknown or empty windows',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw; DELETE FROM turns'); const hour=now-40*D;
    db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_a',1,1_000_000);
    const card={...c,statuses:[{status:'planning',from:iso(hour-D),to:null}],sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(hour),to:iso(hour+3_600_000)}]}],prs:[]};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}});
    const window={projectId:'tracker',from:iso(hour+1_800_000),to:iso(hour+3_600_000)};
    const result=await exportDelivery(db,source,window,settings);const report=await economics(db,source,window,settings);
    expect(result.spend).toHaveLength(1);expect(result.spend[0]).toMatchObject({from:hour+1_800_000,to:hour+3_600_000,hourly:true,cost:{usd:1,estimated:true}});
    expect(result.spend[0].cost.usd).toBe(report.current.projectSpend?.usd);expect(result.sessions[0].spans[0]).toEqual({from:window.from,to:window.to});
    db.exec('DELETE FROM usage_hourly');const emptySource=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[],nextCursor:null}});
    const empty=await exportDelivery(db,emptySource,window,settings);expect([empty.cards,empty.sessions,empty.prs,empty.spend]).toEqual([[],[],[],[]]);
    expect((await exportDelivery(db,emptySource,{projectId:'tracker',from:iso(now-502*D),to:iso(now-501*D)},settings)).spend).toEqual([]);
  }finally{db.close();}
});

it('reports card summaries and includes unknown roles but not sessions without usage',async()=>{
  const db=fixture();try {
    db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('unknown-role',now-D*.6,'thr_unknown','proj_example','claude-code','claude-sonnet-5-5',500_000);
    const card={...c,sessions:[...c.sessions,{threadId:'thr_unused',role:'executor',spans:[{from:iso(now-D),to:iso(now-D*.5)}]},{threadId:'thr_unknown',role:null,spans:[{from:iso(now-D),to:iso(now-D*.5)}]}]};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[{...project,statuses:project.statuses.filter(s=>s.id!=='todo')}]}:{cards:[card],nextCursor:null}});
    const r=await economics(db,source,input,settings);
    expect(r.current.cards[0]).toMatchObject({type:'task',reviewCount:1,closedAt:c.closedAt,cycleMs:D*1.5});
    expect(r.current.roles.find(x=>x.role==='executor')).toMatchObject({sessions:1,medianUsd:{value:2,samples:1}});
    expect(r.current.roles.find(x=>x.role==='unknown')).toMatchObject({sessions:1,total:{usd:1}});
    expect(r.current.medianDirectUsd).toMatchObject({value:5,samples:1});
    expect(r.current.medianCycleMs).toMatchObject({value:D*1.5,samples:1});
    expect(r.current.medianPrUsd).toMatchObject({value:2.5,samples:2});
    expect(r.previous.medianDirectUsd.samples).toBe(0);
  }finally{db.close();}
});


it('page interval is exactly reproducible with the CLI',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  const fake=createFakePluginHost({pluginId:'tokenomos',sdk:sdk()});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured));
  // Recording starts before the longest window the page compares with.
  db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(now-190*D,'claude-code','claude-sonnet-5-5','proj_other','thr_old',1,1);
  // The task has usage: without any, the page leaves its cost unknown and the CLI keeps zero.
  db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)').run('task',now-1.75*D,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  try {
    for(const range of ['day','week','month','3m']) {
      const page=await fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range}) as {trackerId:string;current:{from:string;to:string}};
      const cli=await fake.harness.behavior.runCli(['delivery-economics','--project',page.trackerId,'--from',page.current.from,'--to',page.current.to,'--json']);
      expect(cli.exitCode,`${range}: ${cli.stderr}`).toBe(0);expect(JSON.parse(cli.stdout).current).toEqual(page.current);
    }
    // At local midnight Day is the empty interval [midnight, midnight); no
    // usage before or at the boundary belongs to that interval.
    const midnight=+new Date(2026,11,24);
    db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({done:true,processedThreads:1,totalThreads:1,startedAt:midnight}));
    const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
    insert.run('before-midnight',midnight-1,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
    insert.run('at-midnight',midnight,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
    for(const elapsed of [0,1,12*3_600_000]) {
      clock.mockReturnValue(midnight+elapsed);
      const page=await fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range:'day'}) as {trackerId:string;current:{from:string;to:string;projectSpend:{usd:number|null}};previous:{from:string;to:string}};
      expect(page).toMatchObject({timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});
      expect(page.current.from).toBe(iso(midnight));expect(page.current.to).toBe(iso(midnight+elapsed));
      expect([page.previous.from,page.previous.to]).toEqual([iso(+new Date(2026,11,23)),iso(+new Date(2026,11,23)+elapsed)]);
      if(elapsed===0) { expect(page.current.projectSpend.usd).toBe(0); expect(page.previous.from).toBe(page.previous.to); }
      if(elapsed===1) expect(page.current.projectSpend.usd).not.toBe(0);
      const cli=await fake.harness.behavior.runCli(['delivery-economics','--project',page.trackerId,'--from',page.current.from,'--to',page.current.to,'--json']);
      expect(cli.exitCode,`elapsed ${elapsed}: ${cli.stderr}`).toBe(0);expect(JSON.parse(cli.stdout).current).toEqual(page.current);
    }
    const reversed=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',iso(midnight+1),'--to',iso(midnight),'--json']);
    expect(reversed.exitCode).not.toBe(0);
  } finally {clock.mockRestore();await fake.harness.lifecycle.dispose();}
});

it('paginates tied usage timestamps across projects without skipping or duplicating a row',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw');
    const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
    db.transaction(()=>{for(let i=0;i<2400;i++) insert.run(`row-${i}`,now-D*.75,i%4===1?'thr_stranger':'thr_a',i%2?'proj_other':'proj_example','claude-code','claude-sonnet-5-5',1000);})();
    const r=await economics(db,sdk(),input,settings);
    expect(r.current.projectSpend?.usd).toBeCloseTo(3.6);
    expect(r.current.directSpend?.usd).toBeCloseTo(3.6);
    expect(r.current.roles[0].sessions).toBe(1);
  }finally{db.close();}
});

/** Usage in another bb project: a card session on and off its card, and a session of no card. */
function elsewhere(db:Database.Database) {
  const raw=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,'proj_elsewhere','claude-code','claude-sonnet-5-5',?)");
  raw.run('oracle-on',now-D*.7,'thr_oracle',500_000); raw.run('oracle-off',now-D*.2,'thr_oracle',8_000_000); raw.run('stranger',now-D*.7,'thr_stranger',8_000_000);
}
const oracle={threadId:'thr_oracle',role:'oracle',spans:[{from:iso(now-D*.8),to:iso(now-D*.6)}]};

it('counts a card session in another bb project only for the time of its card',async()=>{
  const db=fixture();try {
    elsewhere(db);
    const card={...c,sessions:[...c.sessions,oracle]};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}});
    const r=await economics(db,source,input,settings);
    expect(r.current.projectSpend?.usd).toBe(5);expect(r.current.directSpend?.usd).toBe(3);expect(r.current.coordination?.usd).toBe(2);
    expect(r.current.cards[0]).toMatchObject({directCost:{usd:5},sessionCount:2});
    expect(r.current.roles.find(x=>x.role==='oracle')).toMatchObject({sessions:1,total:{usd:1}});
    const exported=await exportDelivery(db,source,input,settings);
    expect(exported.spend.filter(x=>x.threadId==='thr_oracle').map(x=>x.cost.usd)).toEqual([1]);
    expect(exported.spend.some(x=>x.threadId==='thr_stranger')).toBe(false);
  }finally{db.close();}
});

it('cuts an hourly unit of another bb project to the card spans',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw; DELETE FROM turns');
    const hour=now-40*D, hourly=db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,'claude-code','claude-sonnet-5-5','proj_elsewhere',?,1,1000000)");
    hourly.run(hour,'thr_oracle'); hourly.run(hour,'thr_stranger');
    const spans=[[0,900_000],[600_000,1_200_000],[1_800_000,2_700_000]].map(([a,b])=>({from:iso(hour+a!),to:iso(hour+b!)}));
    const card={...c,prs:[],reviews:[],sessions:[{...oracle,spans}]};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}});
    const r=await economics(db,source,{projectId:'tracker',from:iso(hour),to:iso(hour+3_600_000)},settings);
    expect(r.current.projectSpend?.usd).toBeCloseTo(2*35/60);expect(r.current.directSpend?.usd).toBeCloseTo(2*35/60);expect(r.current.coordination?.usd).toBeCloseTo(0);
    expect(r.current.projectSpend?.estimated).toBe(true);expect(r.current.roles[0]!.total.usd).toBeCloseTo(2*35/60);
  }finally{db.close();}
});

it('keeps the numbers of a project whose cards have no session elsewhere',async()=>{
  const db=fixture(), other=fixture();try {
    elsewhere(other);
    expect(await economics(other,sdk(),input,settings)).toEqual(await economics(db,sdk(),input,settings));
    expect((await exportDelivery(other,sdk(),input,settings)).spend).toEqual((await exportDelivery(db,sdk(),input,settings)).spend);
  }finally{db.close();other.close();}
});

it('keeps spend and task duration complete when a turn has no end',async()=>{
  const db=fixture();try {
    db.prepare('UPDATE turns SET completed_at=0').run();
    const r=await economics(db,sdk(),input,settings);
    for(const period of [r.current,r.previous]) {
      const role=period.roles.find(x=>x.role==='executor')!;
      expect(role.total.partial).toBe(false);
      expect(role.share.partial).toBe(false);
      expect(role.medianUsd.partial).toBe(false);
      expect(role.p90Usd.partial).toBe(false);
      expect(role.medianTokens.partial).toBe(false);
      expect(role.medianWorkMs.partial).toBe(true);
      expect(role.medianLifetimeMs.partial).toBe(true);
    }
    expect(r.current.cards[0].coverage.reasons).toContain('turn_times_incomplete');
    expect(r.current.cards[0].cycleCoverage.partial).toBe(false);
    expect(r.current.medianCycleMs).toMatchObject({value:D*1.5,partial:false});
    const card={...c,gaps:['status_history_incomplete']};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],nextCursor:null}});
    const incomplete=await economics(db,source,input,settings);
    expect(incomplete.current.cards[0].cycleCoverage.reasons).toContain('status_history_incomplete');
    expect(incomplete.current.medianCycleMs.partial).toBe(true);
  }finally{db.close();}
});

type Window={from:string;to:string;available:boolean};
type Page={current:Window&{to:string;projectSpend:{usd:number|null};coverage:{reasons:string[]}};previous:Window&{projectSpend:{usd:number|null}|null}};
type Past=Window&{fullCostCoverage:{partial:boolean;reasons:string[]}};
/** The page and the series at a fixed local moment, with usage rows of 1M tokens each. */
async function pageAt(moment:number,recorded:number|null,rows:number[],run:(page:(range:string)=>Promise<Page>,series:(range:string,to:string)=>Promise<{periods:Past[]}>)=>Promise<void>) {
  const clock=vi.spyOn(Date,'now').mockReturnValue(moment);
  const fake=createFakePluginHost({pluginId:'tokenomos',sdk:sdk()});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured));
  db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({done:true,processedThreads:1,totalThreads:1,startedAt:moment}));
  if(recorded!==null) db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(recorded,'claude-code','claude-sonnet-5-5','proj_other','thr_old',1,1);
  const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
  rows.forEach((at,i)=>insert.run(`row-${i}`,at,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000));
  try {
    await run(range=>fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range}) as Promise<Page>,
      (range,to)=>fake.harness.behavior.callRpc('delivery.trend',{projectId:'tracker',range,to}) as Promise<{periods:Past[]}>);
  } finally {clock.mockRestore();await fake.harness.lifecycle.dispose();}
}
/** Local [midnight, 12:00 of the last day] of the current window, moved back by whole days. */
const local=(month:number,day:number,hour=0)=>iso(+new Date(2026,month,day,hour));

it('compares with past periods taken up to the same moment',async()=>{
  const moment=+new Date(2026,11,23,12);
  // Today and yesterday before the cut, and three times as much yesterday after it.
  const rows=[+new Date(2026,11,23,11),+new Date(2026,11,22,11),...[13,14,15].map(h=>+new Date(2026,11,22,h))];
  await pageAt(moment,moment-400*D,rows,async(page,series)=>{
    for(const [range,length,days,count] of [['day',1,1,6],['week',7,7,6],['month',30,30,6],['3m',91,91,3]] as const) {
      const r=await page(range), past=await series(range,r.current.to);
      const start=23-(range==='day'?0:range==='week'?6:range==='month'?29:90);
      expect([r.current.from,r.current.to],range).toEqual([local(11,start),local(11,23,12)]);
      expect([r.previous.from,r.previous.to],range).toEqual([local(11,start-days),local(11,23-days,12)]);
      expect([past.periods[0]!.from,past.periods[0]!.to],range).toEqual([local(11,start-2*days),local(11,23-2*days,12)]);
      expect(past.periods,`${range} of ${length} days`).toHaveLength(count);
    }
    const day=await page('day');
    expect(day.current.projectSpend.usd).toBeGreaterThan(0);
    expect(day.previous.projectSpend?.usd).toBe(day.current.projectSpend.usd);
    await expect(series('day',iso(moment+1))).rejects.toThrow('elapsed');
  });
});

it('treats time before the first recorded hour as unknown, not as zero',async()=>{
  const moment=+new Date(2026,11,23,12);
  await pageAt(moment,+new Date(2026,11,20,6),[],async(page,series)=>{
    const day=await page('day'), past=await series('day',day.current.to);
    expect(past.periods.map(p=>p.from)).toEqual([local(11,21),local(11,20)]);
    expect(past.periods.map(p=>p.fullCostCoverage.partial&&p.fullCostCoverage.reasons.includes('retention_expired'))).toEqual([false,true]);
    const week=await page('week');
    expect(week.current.coverage.reasons).toContain('retention_expired');
    expect(week.previous).toMatchObject({available:false,projectSpend:null});
    expect((await series('week',week.current.to)).periods).toEqual([]);
  });
  await pageAt(moment,null,[],async(page,series)=>{
    for(const range of ['day','week','month','3m']) {
      const r=await page(range);
      expect(r.current,range).toMatchObject({available:false,coverage:{reasons:['retention_expired']}});
      expect((await series(range,r.current.to)).periods,range).toEqual([]);
    }
  });
});

it('leaves a task or PR without a usage unit unknown in a window that straddles the first recorded hour',async()=>{
  const db=new Database(':memory:'); for(const sql of MIGRATIONS) db.exec(sql);
  const floor=now-10*D;
  // Five tasks closed and merged before recording began, and one later whose session measured exactly zero.
  const card=(n:number,at:number)=>({...c,key:`EXA-${n}`,closedAt:iso(at),reviews:[],gaps:[],
    statuses:[{status:'todo',from:iso(at-3*D),to:iso(at-2*D)},{status:'planning',from:iso(at-2*D),to:iso(at)},{status:'done',from:iso(at),to:null}],
    sessions:[{threadId:`thr_${n}`,role:'executor',spans:[{from:iso(at-D),to:iso(at)}]}],
    prs:[{repository:'owner/repo',number:n,url:`https://example.com/${n}`,role:'delivers',state:'merged',mergedAt:iso(at)}]});
  const cards=[...[1,2,3,4,5].map(n=>card(n,floor-D)),card(6,now-2*D)];
  const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
  insert.run('zero',now-2.5*D,'thr_6','proj_example','claude-code','claude-sonnet-5-5',0);
  insert.run('later',now-5*D,'','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  const source={callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}};
  const month={projectId:'tracker',from:iso(now-30*D),to:iso(now)};
  try {
    const {current}=await economics(db,sdk(source),month,{...settings,recordedFrom:floor});
    expect(current).toMatchObject({available:true,doneCards:6,medianDirectUsd:{value:0,samples:1,partial:true},medianPrUsd:{value:0,samples:1,partial:true}});
    expect(current.cards.map(x=>x.directCost.usd)).toEqual([null,null,null,null,null,0]);
    expect(current.prs.map(x=>x.cost.usd)).toEqual([null,null,null,null,null,0]);
    // The public report has no recorded start and answers as before.
    const report=await economics(db,sdk(source),month,settings);
    expect(report.current).toMatchObject({medianDirectUsd:{value:0,samples:6},medianPrUsd:{value:0,samples:6}});
  } finally { db.close(); }
});

it('attributes manager time separately from card and coordination, including hourly splits',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw; DELETE FROM usage_hourly');
    const hour=now-40*D;
    db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_a',1,1_000_000);
    db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_manager',1,1_000_000);
    const card={...c,closedAt:null,outcome:null,statuses:[{status:'planning',from:iso(hour-D),to:null}],sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(hour),to:iso(hour+3_600_000)}]}],prs:[],reviews:[]};
    const managers=[{trackerId:'tracker',threadId:'thr_a',from:iso(hour+1_800_000),to:null},{trackerId:'tracker',threadId:'thr_manager',from:iso(hour),to:null}];
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],managers,nextCursor:null}});
    const window={projectId:'tracker',from:iso(hour),to:iso(hour+3_600_000)};
    const r=await economics(db,source,window,settings);
    expect(r.current.projectSpend?.usd).toBe(4);expect(r.current.directSpend?.usd).toBe(1);expect(r.current.coordination?.usd).toBe(0);
    expect(r.current.roles.find(x=>x.role==='manager')).toMatchObject({sessions:2,total:{usd:3,estimated:true}});
    expect(r.current.roles.find(x=>x.role==='impl')?.total.usd).toBe(1);
    expect(r.current.cards[0].directCost.usd).toBe(1);
    expect(r.current.roles.reduce((n,x)=>n+(x.total.usd??0),0)+(r.current.coordination?.usd??0)).toBe(r.current.projectSpend?.usd);
    expect(r.current.spendGroups.find(x=>x.role==='manager')?.total.usd).toBe(3);
    const exported=await exportDelivery(db,source,window,settings);expect(exported.managers).toEqual(managers);expect(exported.cards[0].economics?.directCost.usd).toBe(1);
  }finally{db.close();}
});

it('assigns raw events to the manager from the change instant and keeps the remaining coordination',async()=>{
  const db=fixture();try {
    const managers=[{trackerId:'tracker',threadId:'thr_a',from:iso(now-D*.8),to:null},{trackerId:'tracker',threadId:'thr_unattached',from:iso(now-D),to:null}];
    db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('manager',now-D*.2,'thr_unattached','proj_example','claude-code','claude-sonnet-5-5',500_000);
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[c],managers,nextCursor:null}});
    const r=await economics(db,source,input,settings);
    expect(r.current.projectSpend?.usd).toBe(5);expect(r.current.directSpend?.usd).toBe(0);expect(r.current.coordination?.usd).toBe(2);
    expect(r.current.roles.find(x=>x.role==='manager')).toMatchObject({sessions:2,total:{usd:3}});
    expect(r.current.cards[0].directCost.usd).toBe(2);
    expect(r.current.roles.reduce((n,x)=>n+(x.total.usd??0),0)+(r.current.coordination?.usd??0)).toBe(5);
  }finally{db.close();}
});

it('unions overlapping card spans before allocating an hour split with a manager',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw; DELETE FROM usage_hourly');const hour=now-40*D;
    db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(hour,'claude-code','claude-sonnet-5-5','proj_example','thr_a',1,1_000_000);
    const card={...c,closedAt:null,outcome:null,statuses:[{status:'planning',from:iso(hour-D),to:null}],sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(hour),to:iso(hour+3_600_000)}]}],prs:[],reviews:[]};
    const managers=[{trackerId:'tracker',threadId:'thr_a',from:iso(hour+1_800_000),to:null}];
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card,{...card,key:'EXA-2'}],managers,nextCursor:null}});
    const r=await economics(db,source,{projectId:'tracker',from:iso(hour),to:iso(hour+3_600_000)},settings);
    expect(r.current.projectSpend?.usd).toBe(2);expect(r.current.directSpend?.usd).toBe(1);expect(r.current.coordination?.usd).toBe(0);
    expect(r.current.roles.find(x=>x.role==='impl')?.total.usd).toBe(1);expect(r.current.roles.find(x=>x.role==='manager')?.total.usd).toBe(1);
  }finally{db.close();}
});


it('excludes manager spend from rework in the past trend periods',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw');
    const moment=+new Date(2026,11,23,12), event=+new Date(2026,11,21,11), start=+new Date(2026,11,21,0);
    db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)").run('trend',event,'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
    const card={...c,closedAt:null,outcome:null,statuses:[{status:'planning',from:iso(start),to:null}],sessions:[{threadId:'thr_a',role:'impl',spans:[{from:iso(start),to:null}]}],reviews:[{kind:'code',verdict:'changes',at:iso(start)}],prs:[]};
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards:[card],managers:[{trackerId:'tracker',threadId:'thr_a',from:iso(start),to:null}],nextCursor:null}});
    const r=await trend(db,source,{projectId:'tracker',range:'day',to:iso(moment)},settings);
    expect(r.periods[0].quality.rework?.usd).toBe(0);
  }finally{db.close();}
});

// Losses and models by role. The first recorded hour is set by one hourly row of another project.
const A='claude-sonnet-5-5', B='claude-opus-5-5';
function ledger(recorded=now-100*D) {
  const db=new Database(':memory:'); for(const sql of MIGRATIONS) db.exec(sql);
  return {db,...fill(db,recorded)};
}
function fill(db:Database.Database,recorded:number) {
  db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({done:true,processedThreads:1,totalThreads:1,startedAt:now}));
  db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(recorded,'claude-code',A,'proj_other','thr_old',1,1);
  let rows=0;
  const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
  const use=(threadId:string,at:number,model=A,tokens=1_000_000)=>{insert.run(`row-${rows++}`,at,threadId,'proj_example','claude-code',model,tokens);};
  const turn=(threadId:string,from:number,to:number)=>{db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)').run(threadId,`turn-${rows++}`,from,to);};
  return {use,turn};
}
type Session=[threadId:string,role:string,from:number,to:number|null];
/** A task closed at `at` with the given outcome, or still open. */
function card(key:string,outcome:'done'|'canceled'|null,at:number,sessions:Session[],reviews:[number,'approve'|'changes'][]=[]) {
  const planning={status:'planning',from:iso(now-60*D),to:outcome?iso(at):null};
  return {key,title:'Example',type:'task' as string,closedAt:outcome?iso(at):null,outcome,
    statuses:[{status:'todo',from:iso(now-61*D),to:iso(now-60*D)},planning,...outcome?[{status:outcome,from:iso(at),to:null}]:[]],
    sessions:sessions.map(([threadId,role,from,to])=>({threadId,role,spans:[{from:iso(from),to:to===null?null:iso(to)}]})),
    reviews:reviews.map(([when,verdict])=>({kind:'code',verdict,at:iso(when)})),prs:[],gaps:[] as string[]};
}
type ListArgs={threadIds:string[]};
/** bb answers every card thread as idle, unless it failed or was deleted. */
function bbWith(cards:ReturnType<typeof card>[],{failed={},gone=[],offline=false,calls=[]}:{failed?:Record<string,number>;gone?:string[];offline?:boolean;calls?:unknown[]}={}) {
  const list=async(args:ListArgs)=>{calls.push(args); if(offline) throw Error('offline'); return args.threadIds.filter(id=>!gone.includes(id)).map(id=>({id,status:id in failed?'error':'idle',latestAttentionAt:failed[id]??now}));};
  return {...sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}}) as object,threads:{list}} as never;
}
const report=async(db:Database.Database,source:never,window=input)=>economics(db,source,window,settings);

it('counts the whole-life cost of canceled tasks that spent something',async()=>{
  const {db,use}=ledger(); try {
    use('thr_1',now-2*D); use('thr_1',now-.75*D); use('thr_3',now-.75*D); use('thr_4',now-.75*D);
    const cards=[card('EXA-1','canceled',now-.5*D,[['thr_1','executor',now-3*D,null]]),
      card('EXA-2','canceled',now-.5*D,[['thr_2','executor',now-D,null]]),
      {...card('EXA-3','canceled',now-.5*D,[['thr_3','lead',now-D,null]]),type:'epic'},
      card('EXA-4','done',now-.5*D,[['thr_4','executor',now-D,null]])];
    const r=await report(db,bbWith(cards));
    expect(r.current.losses?.canceled).toMatchObject({cards:1,cost:{usd:4,partial:false}});
    expect(r.previous.losses?.canceled).toMatchObject({cards:0,cost:{usd:0,partial:false}});
  } finally {db.close();}
});

it('counts a failed session once, on its last card, in the period where it failed',async()=>{
  const {db,use,turn}=ledger(); try {
    use('thr_err',now-.8*D); use('thr_err',now-.5*D,A,500_000); use('thr_idle',now-.5*D); use('thr_before',now-1.7*D);
    // A turn completed in the previous window and a last turn without a local end: neither dates the failure.
    turn('thr_err',now-1.5*D,now-1.4*D); turn('thr_err',now-.5*D,0);
    const cards=[card('EXA-1',null,0,[['thr_err','executor',now-1.6*D,now-.7*D]]),
      card('EXA-2',null,0,[['thr_err','executor',now-.6*D,now-.4*D],['thr_idle','executor',now-D,null]]),
      card('EXA-3',null,0,[['thr_before','review',now-1.8*D,now-1.6*D]])];
    const calls:unknown[]=[];
    const r=await report(db,bbWith(cards,{failed:{thr_err:now-.3*D,thr_before:now-1.5*D},calls}));
    expect(r.current.losses?.failed).toMatchObject({sessions:1,cost:{usd:1,partial:false}});
    expect(r.previous.losses?.failed).toMatchObject({sessions:1,cost:{usd:2,partial:false}});
    // One read for both windows; without `archived` it returns archived threads too.
    expect(calls).toEqual([{threadIds:['thr_err','thr_idle','thr_before'],includeHidden:true,limit:200,signal:expect.any(AbortSignal)}]);
  } finally {db.close();}
});

it('asks bb for thread states in batches of 200',async()=>{
  const {db}=ledger(); try {
    const calls:ListArgs[]=[];
    const cards=[card('EXA-1',null,0,Array.from({length:201},(_,i):Session=>[`thr_${i}`,'executor',now-D,null]))];
    await report(db,bbWith(cards,{calls}));
    expect(calls.map(x=>x.threadIds.length)).toEqual([200,1]);
  } finally {db.close();}
});

it('does not count the spend of a failed session twice with its canceled card',async()=>{
  for(const [spentAfterClose,usd,sessions] of [[true,1,1],[false,0,0]] as const) {
    const {db,use}=ledger(); try {
      use('thr_a',now-.75*D); if(spentAfterClose) use('thr_a',now-.3*D,A,500_000);
      const cards=[card('EXA-1','canceled',now-.5*D,[['thr_a','executor',now-.9*D,null]])];
      const r=await report(db,bbWith(cards,{failed:{thr_a:now-.2*D}}));
      expect(r.current.losses?.canceled).toMatchObject({cards:1,cost:{usd:2}});
      expect(r.current.losses?.failed).toMatchObject({sessions,cost:{usd,partial:false}});
    } finally {db.close();}
  }
  // A card canceled in an earlier period excludes nothing.
  const {db,use}=ledger(); try {
    use('thr_a',now-1.75*D); use('thr_a',now-.3*D,A,500_000);
    const cards=[card('EXA-1','canceled',now-1.5*D,[['thr_a','executor',now-1.9*D,null]])];
    const r=await report(db,bbWith(cards,{failed:{thr_a:now-.2*D}}));
    expect(r.current.losses?.canceled).toMatchObject({cards:0,cost:{usd:0}});
    expect(r.current.losses?.failed).toMatchObject({sessions:1,cost:{usd:3}});
  } finally {db.close();}
});

it('asks only the spend after the canceled subtotal to be recorded',async()=>{
  // The session started before the first recorded hour; its card closed after it and nothing was spent since.
  const {db,use}=ledger(now-.8*D); try {
    use('thr_a',now-.75*D);
    const cards=[card('EXA-1','canceled',now-.5*D,[['thr_a','executor',now-.9*D,null]])];
    const r=await report(db,bbWith(cards,{failed:{thr_a:now-.2*D}}));
    expect(r.current.losses?.canceled.cost.partial).toBe(true);
    expect(r.current.losses?.failed).toMatchObject({sessions:0,cost:{usd:0,partial:false}});
  } finally {db.close();}
});

it('counts a canceled card and a failed session whose spend has no price',async()=>{
  const {db,use}=ledger(); try {
    use('thr_c',now-.75*D,'example-unpriced'); use('thr_f',now-.75*D,'example-unpriced');
    const cards=[card('EXA-1','canceled',now-.5*D,[['thr_c','executor',now-.9*D,null]]),card('EXA-2',null,0,[['thr_f','executor',now-.9*D,null]])];
    const r=await report(db,bbWith(cards,{failed:{thr_f:now-.2*D}}));
    expect(r.current.losses?.canceled).toMatchObject({cards:1,cost:{usd:null,partial:true}});
    expect(r.current.losses?.failed).toMatchObject({sessions:1,cost:{usd:null,partial:true}});
  } finally {db.close();}
});

it('keeps failed sessions unknown when bb does not answer or leaves a thread out',async()=>{
  const {db,use}=ledger(); try {
    use('thr_a',now-.75*D); use('thr_gone',now-.75*D);
    const cards=[card('EXA-1','canceled',now-.5*D,[['thr_a','executor',now-.9*D,null]]),card('EXA-2',null,0,[['thr_gone','executor',now-.9*D,null]])];
    const offline=await report(db,bbWith(cards,{offline:true}));
    expect(offline.current.available).toBe(true);
    expect(offline.current.losses?.failed).toBeNull();
    expect(offline.current.losses?.canceled).toMatchObject({cards:1,cost:{usd:2,partial:false}});
    const gone=await report(db,bbWith(cards,{gone:['thr_gone']}));
    expect(gone.current.losses?.failed).toMatchObject({sessions:0,cost:{usd:null,partial:true}});
    // Its spans do not reach the previous window, so that one stays a measured zero.
    expect(gone.previous.losses?.failed).toMatchObject({sessions:0,cost:{usd:0,partial:false}});
    const counted=await report(db,bbWith(cards,{gone:['thr_gone'],failed:{thr_a:now-.2*D}}));
    expect(counted.current.losses?.failed?.cost.partial).toBe(true);
  } finally {db.close();}
});

it('gives the page, the command and the export the same losses and models from the first recorded hour',async()=>{
  const {mkdtemp,readFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  const dir=await mkdtemp(join(tmpdir(),'tokenomos-losses-'));
  try {
    for(const spent of [true,false]) {
      const cards=[card('EXA-1','canceled',now-D,[['thr_c','executor',now-4*D,now-D]]),...spent?[card('EXA-2',null,0,[['thr_f','executor',now-4*D,null]])]:[]];
      const fake=createFakePluginHost({pluginId:'tokenomos',sdk:bbWith(cards,{failed:{thr_f:now-D}})});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
      const {use}=fill(db,now-3*D); if(spent) { use('thr_c',now-2*D); use('thr_f',now-2*D); }
      const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:A,label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
      registerCli(fake.bb,registerRpc(fake.bb,db,configured));
      try {
        const page=await fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range:'week'}) as {current:{from:string;to:string;losses:{canceled:{cards:number;cost:{usd:number|null;partial:boolean}};failed:{cost:{partial:boolean}}};models:unknown[]}};
        const {from,to,losses,models}=page.current, window=['--project','tracker','--from',from,'--to',to];
        const cli=JSON.parse((await fake.harness.behavior.runCli(['delivery-economics',...window,'--json'])).stdout).current;
        const out=join(dir,String(spent));
        expect((await fake.harness.behavior.runCli(['delivery-export',...window,'--out',out])).exitCode).toBe(0);
        const manifest=JSON.parse(await readFile(join(out,'manifest.json'),'utf8'));
        for(const other of [cli,manifest]) { expect(other.losses).toEqual(losses); expect(other.models).toEqual(models); }
        const text=(await fake.harness.behavior.runCli(['delivery-economics',...window])).stdout;
        if(spent) {
          expect(losses.canceled).toMatchObject({cards:1,cost:{partial:true}}); expect(losses.canceled.cost.usd).not.toBeNull(); expect(losses.failed.cost.partial).toBe(true);
          expect(text).toMatch(/Losses: canceled cards \$\d+\.\d{2} \(partial\).*; cards 1/);
          expect(text).toMatch(/Losses: failed sessions \$\d+\.\d{2} \(partial\).*; sessions 1/);
          expect(text).toContain(`Model executor ${A}: sessions 2; reviewed tasks 0; not enough data`);
        } else {
          expect(losses.canceled).toMatchObject({cards:0,cost:{usd:null,partial:true}});
          expect(text).toContain('Losses: canceled cards ? (partial); cards 0');
        }
      } finally {await fake.harness.lifecycle.dispose();}
    }
  } finally {clock.mockRestore();await rm(dir,{recursive:true,force:true});}
});

/** `count` executor sessions of one model, each on its own Done task; `reviews(i)` are that task's code reviews. */
function tasks(prefix:string,count:number,model:string,use:(threadId:string,at:number,model:string)=>void,reviews:(i:number)=>[number,'approve'|'changes'][]) {
  return Array.from({length:count},(_,i)=>{use(`thr_${prefix}${i}`,now-.6*D,model); return card(`${prefix}-${i}`,'done',now-.3*D,[[`thr_${prefix}${i}`,'executor',now-.9*D,now-.4*D]],reviews(i));});
}

it('compares models only from ten sessions and, for the executor, ten reviewed tasks',async()=>{
  for(const reviewedTasks of [10,9]) {
    const {db,use,turn}=ledger(); try {
      // Four first approvals; task 4 is approved only after a change, which does not count.
      const cards=[...tasks('A',10,A,use,i=>i>=reviewedTasks?[]:i===4?[[now-.55*D,'changes'],[now-.45*D,'approve']]:[[now-.5*D,i<4?'approve':'changes']]),...tasks('B',9,B,use,()=>[])];
      for(let i=0;i<10;i++) turn(`thr_A${i}`,now-.8*D,now-.7*D);
      const rows=(await report(db,bbWith(cards))).current.models;
      expect(rows.map(r=>[r.role,r.model,r.sessions])).toEqual([['executor',A,10],['executor',B,9]]);
      expect(rows[1]).toMatchObject({reviewed:0,medianUsd:null,medianWorkMs:null,firstApprovals:null,firstApprovalFraction:null});
      if(reviewedTasks===10) expect(rows[0]).toMatchObject({reviewed:10,firstApprovals:4,firstApprovalFraction:.4,medianUsd:{value:2,samples:10,partial:false},medianWorkMs:{value:expect.closeTo(.1*D),samples:10}});
      else expect(rows[0]).toMatchObject({reviewed:9,medianUsd:null,medianWorkMs:null,firstApprovals:null,firstApprovalFraction:null});
    } finally {db.close();}
  }
});

it('marks a model median estimated when a session owns part of a recorded hour',async()=>{
  const {db}=ledger(); try {
    // Older than the raw events are kept: only the hourly total is left.
    const hour=Math.floor((now-50*D)/3_600_000)*3_600_000, window={...input,from:iso(now-51*D),to:iso(now-49*D)};
    const hourly=db.prepare('INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)');
    const cards=[card('EXA-1',null,0,Array.from({length:10},(_,i):Session=>{hourly.run(hour,'claude-code',A,'proj_example',`thr_${i}`,1,1_000_000);return [`thr_${i}`,'review',hour+1_800_000,hour+3_600_000];}))];
    const [row]=(await report(db,bbWith(cards),window)).current.models;
    expect(row!.medianUsd).toMatchObject({samples:10,estimated:true});
  } finally {db.close();}
});

it('leaves out a task whose executor work before the review began before the first recorded hour',async()=>{
  const {db,use}=ledger(now-D); try {
    const cards=tasks('A',10,A,use,()=>[[now-.5*D,'approve']]);
    // The first task's span starts before anything was recorded: who else wrote it is unknown.
    cards[0]!.sessions[0]!.spans[0]!.from=iso(now-1.5*D);
    const [row]=(await report(db,bbWith(cards))).current.models;
    expect(row).toMatchObject({sessions:10,reviewed:9,medianUsd:null,firstApprovalFraction:null});
  } finally {db.close();}
});

it('prints each period under its own heading, with the comparison caveat above the models',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try {
    const cards=[card('EXA-1','canceled',now-D,[['thr_now','executor',now-4*D,now-D]]),card('EXA-2','canceled',now-9*D,[['thr_before','executor',now-12*D,now-9*D]])];
    const fake=createFakePluginHost({pluginId:'tokenomos',sdk:bbWith(cards)});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
    const {use}=fill(db,now-100*D); use('thr_now',now-2*D); use('thr_before',now-10*D,A,3_000_000);
    const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:A,label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
    registerCli(fake.bb,registerRpc(fake.bb,db,configured));
    try {
      const window=['--project','tracker','--from',iso(now-7*D),'--to',iso(now)];
      const {current,previous}=JSON.parse((await fake.harness.behavior.runCli(['delivery-economics',...window,'--json'])).stdout);
      const usd=(p:typeof current)=>`Losses: canceled cards $${p.losses.canceled.cost.usd.toFixed(2)}`;
      expect(usd(current)).not.toBe(usd(previous));
      const text=(await fake.harness.behavior.runCli(['delivery-economics',...window])).stdout;
      const at=[`${current.from} – ${current.to}`,usd(current),'The model comparison is not direct',`Model executor ${A}`,`${previous.from} – ${previous.to}`,usd(previous)].map(x=>text.indexOf(x));
      expect(at[0]).toBeGreaterThan(0);
      expect(at).toEqual([...at].sort((a,b)=>a-b));
    } finally {await fake.harness.lifecycle.dispose();}
  } finally {clock.mockRestore();}
});

it('gives a task to the only model that wrote it before its first review',async()=>{
  const {db,use}=ledger(); try {
    // Two models in one session before the review: left out.
    use('thr_two',now-.8*D); use('thr_two',now-.7*D,B,500_000);
    // A helper Codex runs itself does not count as a second model.
    use('thr_helper',now-.8*D); use('thr_helper',now-.7*D,'codex-auto-review',1000);
    // Written by A before the window, reworked by B inside it.
    use('thr_old',now-2.5*D); use('thr_rework',now-.5*D,B);
    const cards=[card('EXA-1','done',now-.3*D,[['thr_two','executor',now-.9*D,now-.4*D]],[[now-.6*D,'approve']]),
      card('EXA-2','done',now-.3*D,[['thr_helper','executor',now-.9*D,now-.4*D]],[[now-.6*D,'approve']]),
      card('EXA-3','done',now-.3*D,[['thr_old','executor',now-3*D,now-2*D],['thr_rework','impl',now-.6*D,now-.4*D]],[[now-2*D,'changes'],[now-.4*D,'approve']])];
    const rows=(await report(db,bbWith(cards))).current.models;
    expect(Object.fromEntries(rows.map(r=>[r.model,[r.sessions,r.reviewed]]))).toEqual({[A]:[2,2],[B]:[1,0]});
  } finally {db.close();}
});

it('merges the names of a role and measures quality only for the executor',async()=>{
  const {db,use}=ledger(); try {
    const spans=(threadId:string,role:string):Session=>{use(threadId,now-.6*D);return [threadId,role,now-.9*D,now-.4*D];};
    const cards=[card('EXA-1',null,0,[spans('thr_i','impl'),spans('thr_e','executor'),spans('thr_c','critic'),spans('thr_p','plan-review'),spans('thr_l','lead'),
      ...Array.from({length:10},(_,i)=>spans(`thr_r${i}`,i%2?'review':'reviewer'))])];
    const rows=(await report(db,bbWith(cards))).current.models;
    expect(rows.map(r=>[r.role,r.sessions])).toEqual([['executor',2],['review',10],['plan-review',1],['critic',1]]);
    expect(rows[1]).toMatchObject({medianUsd:{value:2},reviewed:null,firstApprovals:null,firstApprovalFraction:null});
  } finally {db.close();}
});

it('says nothing about losses or models before the first recorded hour',async()=>{
  const {db,use}=ledger(now-.5*D); try {
    use('thr_a',now-.25*D);
    const r=await report(db,bbWith([card('EXA-1',null,0,[['thr_a','executor',now-3*D,null]])]));
    expect(r.previous).toMatchObject({available:true,losses:null,models:[]});
    expect(r.current.losses).not.toBeNull(); expect(r.current.models).toHaveLength(1);
  } finally {db.close();}
});

/** Card times are offsets in seconds from a moment inside the current window. */
const base=now-D/2, at=(n:number)=>base+n*1000;
type Span=[thread:string,from:number,to:number];
function task(key:string,length:number,spans:Span[],extra:Record<string,unknown>={}) {
  return {...c,key,closedAt:iso(at(length)),statuses:[{status:'todo',from:iso(at(-5000)),to:iso(at(-4000))},{status:'planning',from:iso(at(0)),to:iso(at(length))},{status:'done',from:iso(at(length)),to:null}],
    sessions:spans.map(([threadId,from,to])=>({threadId,role:'executor',spans:[{from:iso(at(from)),to:iso(at(to))}]})),reviews:[],prs:[] as unknown[],pauses:[] as unknown[]|undefined,gaps:[] as string[],...extra};
}
const pause=(reason:string,from:number,to:number|null)=>({reason,from:iso(at(from)),to:to===null?null:iso(at(to))});
function withTurns(turns:[thread:string,from:number,to:number|null][]) {
  const db=fixture(); db.exec('DELETE FROM turns');
  // Recording began long before the tasks of these tests.
  db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(now-190*D,'claude-code','claude-sonnet-5-5','proj_other','thr_old',1,1);
  const insert=db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)');
  turns.forEach(([thread,from,to],i)=>insert.run(thread,`t${i}`,at(from),to===null?0:at(to)));
  return db;
}
const history=(cards:unknown[],ci?:(input:{repository:string;refs:string[]})=>unknown)=>sdk({callRpc:async({method,input}:{method:string;input:{repository:string;refs:string[]}})=>{
  if(method==='listProjects') return {projects:[project]};
  if(method==='buildTimes.v1') { if(!ci) throw Error('plugin_missing'); return ci(input); }
  return {cards,nextCursor:null};
}});

it('splits each task cycle into parts that never overlap and weighs tasks equally',async()=>{
  const db=withTurns([['thr_a',-5,20],['thr_b',10,35],['thr_a',90,110],['thr_c',0,200]]);try {
    const first=task('EXA-1',100,[['thr_a',-10,150],['thr_b',-10,150]],{pauses:[pause('owner_question',30,60),pause('other',50,80)]});
    const r=await economics(db,history([first]),input,settings);
    expect(r.current.cards[0]).toMatchObject({workMs:45_000,timeSplit:{ownerWaitMs:25_000,pauseMs:20_000,otherMs:10_000,coverage:{partial:false}}});
    expect(r.current.cardTime).toEqual({shares:{work:.45,ownerWait:.25,pause:.2,other:.1},samples:1,coverage:{partial:false,reasons:[]}});
    expect(r.current.medianWorkMs).toMatchObject({value:45_000,partial:false});
    const two=await economics(db,history([first,task('EXA-2',200,[['thr_c',0,200]])]),input,settings);
    expect(two.current.cardTime.samples).toBe(2);
    expect(two.current.cardTime.shares!.work).toBeCloseTo(.725);
    expect(two.current.cardTime.shares!.ownerWait).toBeCloseTo(.125);
  }finally{db.close();}
});

it('clips work to assignment spans and pauses to the cycle',async()=>{
  const db=withTurns([['thr_a',-50,100]]);try {
    const run=async(card:unknown)=>(await economics(db,history([card]),input,settings)).current;
    const assigned=await run(task('EXA-1',100,[['thr_a',10,30]],{pauses:[pause('manual',-20,5),pause('manual',60,null)]}));
    expect(assigned.cards[0]).toMatchObject({workMs:20_000,timeSplit:{ownerWaitMs:0,pauseMs:45_000,otherMs:35_000}});
    const unrecorded=await run(task('EXA-1',100,[['thr_a',10,30]],{pauses:undefined}));
    expect(unrecorded.cards[0].timeSplit).toMatchObject({pauseMs:0,otherMs:80_000,coverage:{partial:true,reasons:['pauses_unavailable']}});
    expect(unrecorded.cardTime).toMatchObject({samples:1,coverage:{partial:true,reasons:['pauses_unavailable']}});
    const instant=await run(task('EXA-1',0,[['thr_a',-10,0]]));
    expect(instant.cards[0]).toMatchObject({cycleMs:0,workMs:0,timeSplit:{ownerWaitMs:0,pauseMs:0,otherMs:0,shares:null}});
    expect(instant.cardTime).toEqual({shares:null,samples:0,coverage:{partial:false,reasons:[]}});
    const noStart=task('EXA-1',100,[['thr_a',0,100]],{statuses:[{status:'planning',from:iso(at(0)),to:iso(at(100))},{status:'done',from:iso(at(100)),to:null}]});
    const unknown=await run(noStart);
    expect(unknown.cards[0].timeSplit).toBeNull();
    expect(unknown.cardTime).toMatchObject({shares:null,samples:0,coverage:{partial:true,reasons:['start_unknown']}});
  }finally{db.close();}
});

it('tells unknown work from a known zero',async()=>{
  // thr_ok has its turns outside the cycle, thr_open has one unfinished turn, thr_half a measured and an unfinished one.
  const db=withTurns([['thr_ok',-500,-400],['thr_open',10,null],['thr_half',0,40],['thr_half',50,null]]);try {
    const run=async(cards:unknown[])=>(await economics(db,history(cards),input,settings)).current;
    const lost=await run([task('EXA-1',100,[],{sessions:[{threadId:'thr_lost',role:'executor',spans:[]}],gaps:['session_times_incomplete']})]);
    expect(lost.cards[0]).toMatchObject({workMs:null,timeSplit:null});
    expect(lost.cardTime).toMatchObject({shares:null,samples:0,coverage:{partial:true,reasons:['session_times_incomplete']}});
    const open=await run([task('EXA-1',100,[['thr_open',0,100]]),task('EXA-2',100,[['thr_ok',-600,100]])]);
    expect(open.cards.find(x=>x.key==='EXA-1')).toMatchObject({workMs:null,timeSplit:null});
    expect(open.cards.find(x=>x.key==='EXA-2')).toMatchObject({workMs:0,timeSplit:{otherMs:100_000,coverage:{partial:false}}});
    expect(open.cardTime).toMatchObject({shares:{work:0,other:1},samples:1,coverage:{partial:true,reasons:['turn_times_incomplete']}});
    const half=await run([task('EXA-1',100,[['thr_half',0,100]])]);
    expect(half.cards[0]).toMatchObject({workMs:40_000,timeSplit:{otherMs:60_000,coverage:{partial:true,reasons:['turn_times_incomplete']}}});
    expect(half.cardTime).toMatchObject({samples:1,coverage:{partial:true}});
  }finally{db.close();}
});

const merged=(repository:string,number:number,extra:Record<string,unknown>={})=>({repository,number,url:`https://example.com/${number}`,role:'delivers',state:'merged',openedAt:iso(at(-100)),mergedAt:iso(at(100)),additions:10,deletions:5,changedFiles:2,...extra});
const built=(ref:string,extra:Record<string,unknown>={})=>({ref,status:'complete',buildMs:600_000,queueMs:180_000,reruns:2,measuredAttempts:3,missingAttempts:0,...extra});
const answer=(refs:string[],item:(ref:string)=>unknown,extra:Record<string,unknown>={})=>({repository:'owner/repo',checkedAt:iso(at(500)),stale:false,coveredSince:iso(now-30*D),items:refs.map(item),...extra});

it('reports the path of merged PRs with one CI lookup for each batch of a repository',async()=>{
  const db=fixture();try {
    const many=Array.from({length:201},(_,i)=>merged('owner/repo',i+1));
    const before=merged('owner/repo',900,{openedAt:iso(at(-90_000)),mergedAt:iso(at(-86_000))});
    const card=task('EXA-1',100,[['thr_a',0,100]],{prs:[...many,before,merged('owner/other',1)]});
    const linked=task('EXA-2',100,[['thr_b',0,100]],{prs:[merged('owner/repo',1)]});
    const calls:{repository:string;refs:string[]}[]=[];
    const r=await economics(db,history([card,linked],i=>{calls.push(i);return answer(i.refs,ref=>built(ref,ref==='pr:2'?{buildMs:0,queueMs:0,reruns:0}:{}));}),input,settings);
    expect(calls.map(x=>[x.repository,x.refs.length])).toEqual([['owner/repo',200],['owner/repo',2],['owner/other',1]]);
    expect(r.current.prs).toHaveLength(202);
    expect(r.previous.prs.map(p=>p.number)).toEqual([900]);
    expect(r.current.prs[0]).toMatchObject({cards:[{key:'EXA-1',title:'Example'},{key:'EXA-2',title:'Example'}],openToMergeMs:200_000,additions:10,deletions:5,changedFiles:2,buildMs:600_000,queueMs:180_000,reruns:2,ciPartial:false});
    expect(r.current.prs[1]).toMatchObject({buildMs:0,queueMs:0,reruns:0,ciPartial:false});
    expect(r.current.prSummary).toMatchObject({merged:202,openToMergeMs:{value:200_000,partial:false},changedLines:{value:15},changedFiles:{value:2},buildMs:{value:600_000,partial:false},queueMs:{value:180_000},reruns:{total:402,prs:201,samples:202,partial:false}});
  }finally{db.close();}
});

it('keeps unknown PR values null and marks incomplete CI history',async()=>{
  const db=fixture();try {
    const prs=[merged('owner/repo',1,{openedAt:null,additions:null,deletions:null,changedFiles:null}),merged('owner/repo',2),merged('owner/repo',3),merged('owner/repo',4,{additions:0,deletions:0,changedFiles:0})];
    const card=task('EXA-1',200,[['thr_a',0,100]],{prs});
    const run=async(ci?:Parameters<typeof history>[1])=>(await economics(db,history([card],ci),input,settings)).current;
    const none=await run();
    expect(none.prs[0]).toMatchObject({openToMergeMs:null,additions:null,buildMs:null,queueMs:null,reruns:null,ciPartial:false});
    expect(none.prs[3]).toMatchObject({openToMergeMs:200_000,additions:0,changedFiles:0});
    expect(none.prSummary).toMatchObject({merged:4,openToMergeMs:{value:200_000,samples:3,partial:true},changedLines:{value:15,samples:3,partial:true},buildMs:{value:null,samples:0,partial:true},reruns:{total:null,prs:null,samples:0,partial:true}});
    expect(none.cards[0].cycleMs).toBe(200_000);
    const mixed=await run(i=>answer(i.refs,ref=>ref==='pr:2'?built(ref,{status:'partial'}):ref==='pr:3'?built(ref,{status:'none',buildMs:null,queueMs:null,reruns:null}):built(ref)));
    // PR 1 has no open time, so its history cannot be shown to cover it.
    expect(mixed.prs.map(p=>[p.buildMs,p.ciPartial])).toEqual([[600_000,true],[600_000,true],[null,false],[600_000,false]]);
    expect(mixed.prSummary).toMatchObject({buildMs:{value:600_000,samples:3,partial:true},reruns:{total:6,prs:3,samples:3,partial:true}});
    for(const extra of [{stale:true},{checkedAt:iso(at(50))},{checkedAt:null},{coveredSince:iso(at(0))},{coveredSince:null}]) {
      const r=await run(i=>answer(i.refs,ref=>built(ref),extra));
      expect(r.prs[3].ciPartial,JSON.stringify(extra)).toBe(true);
      expect(r.prSummary.buildMs.partial).toBe(true);
    }
  }finally{db.close();}
});

it('gives the page, the CLI and the export the same waits and PR path',async()=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  const card=task('EXA-1',100,[['thr_a',0,100]],{pauses:[pause('owner_question',30,60)],prs:[merged('owner/repo',7)]});
  const calls:string[]=[];
  const source=history([card],i=>{calls.push(i.repository);return answer(i.refs,ref=>built(ref));});
  const fake=createFakePluginHost({pluginId:'tokenomos',sdk:source});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured));
  db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(now-190*D,'claude-code','claude-sonnet-5-5','proj_other','thr_old',1,1);
  db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)').run('thr_a','t',at(0),at(40));
  // Without any usage the page leaves a task's cost unknown and the CLI keeps zero.
  db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)').run('task',at(1),'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  try {
    const page=await fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range:'week'}) as Awaited<ReturnType<typeof economics>>;
    expect(page.current.cardTime.shares).toEqual({work:.4,ownerWait:.2,pause:0,other:.4});
    expect(page.current.prSummary.merged).toBe(1);
    const args=['delivery-economics','--project','tracker','--from',page.current.from,'--to',page.current.to];
    const json=await fake.harness.behavior.runCli([...args,'--json']);
    expect(JSON.parse(json.stdout!).current).toEqual(page.current);
    const text=(await fake.harness.behavior.runCli(args)).stdout!;
    expect(text).toContain('Card time: agent work 40%; owner wait 20%; pause 0%; other 40%; tasks 1');
    expect(text).toContain('work <1 min; owner wait <1 min; pause 0 min; other <1 min');
    expect(text).toContain('PR path: merged 1; median open to merge 3 min; changed lines 15; files 2; CI builds 10 min; machine wait 3 min; CI reruns 2 in 1 of 1 PRs');
    expect(text).toContain('PR owner/repo#7 [EXA-1]: ');
    // Money has cents and time has no raw milliseconds.
    expect(text).not.toMatch(/\$\d+\.(\d(?!\d)|\d{3})| ms\b/);
    expect(text).toContain('open to merge 3 min; +10 -5, files 2; CI builds 10 min; machine wait 3 min; reruns 2');
    const window={projectId:'tracker',from:page.current.from,to:page.current.to};
    const exported=await exportDelivery(db,source,window,{...settings,now});
    expect(exported.manifest).toMatchObject({cardTime:page.current.cardTime,prSummary:page.current.prSummary});
    expect(exported.cards[0].economics).toMatchObject({workMs:page.current.cards[0].workMs,timeSplit:page.current.cards[0].timeSplit});
    const {url:_url,cards:_cards,...row}=page.current.prs[0];
    expect(exported.prs).toEqual([{...row,cardKeys:['EXA-1']}]);
    calls.length=0;
    await trend(db,source,{projectId:'tracker',range:'week',to:page.current.to},{...settings,now});
    expect(calls).toEqual([]);
  }finally{clock.mockRestore();await fake.harness.lifecycle.dispose();}
});

it.each([
  ['measured work',[0,40] as const,40_000],
  ['no measured work',[-600,-500] as const,null],
])('gives the page, the CLI and the export one timing coverage for a task older than the first usage hour, with %s',async(_name,turn,workMs)=>{
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  // The task starts 20 seconds before the first recorded hour.
  const card=task('EXA-1',100,[['thr_a',-20,100]],{statuses:[{status:'todo',from:iso(at(-5000)),to:iso(at(-4000))},{status:'planning',from:iso(at(-20)),to:iso(at(100))},{status:'done',from:iso(at(100)),to:null}],pauses:[pause('owner_question',60,80)]});
  const source=history([card]);
  const fake=createFakePluginHost({pluginId:'tokenomos',sdk:source});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured));
  db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?)").run(base,'claude-code','claude-sonnet-5-5','proj_other','thr_old',1,1);
  db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)').run('task',at(1),'thr_a','proj_example','claude-code','claude-sonnet-5-5',1_000_000);
  db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)').run('thr_a','t',at(turn[0]),at(turn[1]));
  try {
    const page=await fake.harness.behavior.callRpc('delivery.page',{projectId:'tracker',range:'week'}) as Awaited<ReturnType<typeof economics>>;
    const window={projectId:'tracker',from:page.current.from,to:page.current.to};
    const json=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',window.from,'--to',window.to,'--json']);
    const cli=(JSON.parse(json.stdout!) as typeof page).current;
    const exported=await exportDelivery(db,source,window,{...settings,now});
    expect(page.current.cards[0].workMs).toBe(workMs);
    expect(page.current.cardTime.coverage.reasons).toContain('retention_expired');
    for(const other of [cli.cards[0],exported.cards[0].economics!]) {
      expect(other.workMs).toBe(workMs);
      expect(other.timeSplit).toEqual(page.current.cards[0].timeSplit);
    }
    expect(cli.cardTime).toEqual(page.current.cardTime);
    expect(exported.manifest.cardTime).toEqual(page.current.cardTime);
    expect(cli.medianWorkMs).toEqual(page.current.medianWorkMs);
  }finally{clock.mockRestore();await fake.harness.lifecycle.dispose();}
});

it('sums each past window of the trend from its own units, over gaps, a clock change and a billed hour on the edge',async()=>{
  const zone=process.env.TZ; process.env.TZ='Europe/Nicosia';
  const db=new Database(':memory:'); try {
    for(const sql of MIGRATIONS) db.exec(sql);
    db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({processedThreads:1,totalThreads:1,done:true,startedAt:now}));
    // 2 April 2026, 12:30: the clock moved forward on 29 March, inside the six past days.
    const moment=+new Date(2026,3,2,12,30), local=(day:number,hour:number,minute=0)=>+new Date(2026,2,day,hour,minute);
    const raw=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,'proj_example','claude-code','claude-sonnet-5-5',?)");
    const hourly=db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,'claude-code','claude-sonnet-5-5','proj_example',?,1,?)");
    // 31 March first, as the trend returns them. Raw usage is kept from 29 March 13:00, what is older is billed by the hour.
    const days=[31,30,29,28,27,26];
    const cards=days.map((day,i)=>{const thread=`thr_${day}`, close=local(day,10);
      hourly.run(local(20,9),thread,1_000_000);
      if(day>29) { raw.run(thread,local(day,9),thread,(i+1)*1_000_000); raw.run(`in${day}`,local(day,12,15),'',1_000_000); raw.run(`out${day}`,local(day,12,45),'',8_000_000); }
      else { hourly.run(local(day,9),thread,(i+1)*1_000_000); hourly.run(local(day,12),'',1_000_000); hourly.run(local(day,20),'',8_000_000); }
      return {...c,key:`EXA-${i+1}`,closedAt:iso(close),statuses:[{status:'planning',from:iso(local(20,8)),to:iso(close)},{status:'done',from:iso(close),to:null}],sessions:[{threadId:thread,role:'executor',spans:[{from:iso(local(20,8)),to:iso(close)}]}],prs:[],reviews:[]};
    });
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}});
    const options={...settings,now:moment,rawRetentionDays:4};
    const {periods}=await trend(db,source,{projectId:'tracker',range:'day',to:iso(moment)},options);
    expect(periods.map(p=>[p.from,p.to])).toEqual(days.map(day=>[iso(local(day,0)),iso(local(day,12,30))]));
    expect(Date.parse(periods[2]!.to)-Date.parse(periods[2]!.from)).toBe(11.5*3_600_000);
    // $2 a million tokens. The project: the task's day plus the coordination before 12:30, half of an hour billed across it.
    expect(periods.map(p=>p.fullCostPerDoneCardUsd)).toEqual(days.map((day,i)=>2*(i+1)+(day>29?2:1)));
    // The task: its whole life, the hour of 20 March included.
    expect(periods.map(p=>p.medianDirectUsd.value)).toEqual(days.map((_,i)=>2*(i+2)));
    // The report of one window alone reads every unit: the trend answers the same.
    for(const past of periods) { const {current}=await economics(db,source,{projectId:'tracker',from:past.from,to:past.to},options); expect(past).toEqual(trendPeriodSchema.parse({...current,prCount:current.prs.length})); }
  } finally {db.close(); if(zone===undefined) delete process.env.TZ; else process.env.TZ=zone;}
});

it('splits a billed hour between two past days that both touch it',async()=>{
  const zone=process.env.TZ; process.env.TZ='Asia/Kolkata';
  const db=fixture(); try {
    // Half an hour off UTC: the billed hour from 23:30 to 00:30 touches the day that ends at 23:50 and the next one.
    db.exec('DELETE FROM usage_raw; DELETE FROM turns');
    const moment=+new Date(2026,3,2,23,50), hour=+new Date(2026,2,30,23,30);
    db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls,fresh_in) VALUES (?,'claude-code','claude-sonnet-5-5','proj_example','',1,6000000)").run(hour);
    const cards=[30,31].map((day,i)=>{const close=+new Date(2026,2,day,10);return {...c,key:`EXA-${i+1}`,closedAt:iso(close),statuses:[{status:'planning',from:iso(close-D),to:iso(close)},{status:'done',from:iso(close),to:null}],sessions:[],prs:[],reviews:[]};});
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}});
    const {periods}=await trend(db,source,{projectId:'tracker',range:'day',to:iso(moment)},{...settings,now:moment,rawRetentionDays:1});
    // $12 for the hour, newest first: 30 of its minutes are in 31 March, 20 in 30 March.
    expect(periods.slice(0,2).map(p=>p.fullCostPerDoneCardUsd)).toEqual([6,4]);
  } finally {db.close(); if(zone===undefined) delete process.env.TZ; else process.env.TZ=zone;}
});

it('exports the card keys of each PR in history order, once for each card',async()=>{
  const db=fixture();try {
    const link=(number:number,over:Record<string,unknown>={})=>({...c.prs[0]!,number,mergedAt:input.from,...over});
    const card=(key:string,prs:ReturnType<typeof link>[])=>({...c,key,prs});
    const cards=[card('EXA-3',[link(1)]),card('EXA-1',[link(1),link(2),link(2)]),card('EXA-2',[link(1,{repository:'owner/other'}),link(2)]),
      card('EXA-4',[link(1,{role:'related'}),link(2,{mergedAt:iso(now-D-1)}),link(3,{mergedAt:input.to}),link(4,{mergedAt:null,state:'open'})])];
    const source=sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}});
    const {prs}=await exportDelivery(db,source,input,settings);
    expect(prs.map(p=>[p.repository,p.number,p.cardKeys])).toEqual([['owner/repo',1,['EXA-3','EXA-1']],['owner/repo',2,['EXA-1','EXA-2']],['owner/other',1,['EXA-2']]]);
    expect(JSON.stringify(prs)).not.toMatch(/https|Example|"url"|"title"|"cards"/);
  }finally{db.close();}
});

it('builds the card keys without reading every card again for each PR',async()=>{
  const db=fixture(), parse=historySchema.parse.bind(historySchema);
  let reads=0;
  const spy=vi.spyOn(historySchema,'parse').mockImplementation((value:unknown)=>{const page=parse(value);for(const card of page.cards){const {prs}=card;Object.defineProperty(card,'prs',{get:()=>{reads++;return prs;}});}return page;});
  try {
    const counts:number[]=[];
    for(const n of [100,500,1000]) {
      const cards=Array.from({length:n},(_,i)=>({...c,key:`EXA-${i+1}`,sessions:[],reviews:[],prs:[{...c.prs[0]!,number:i+1}]}));
      reads=0;
      const {prs}=await exportDelivery(db,sdk({callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[project]}:{cards,nextCursor:null}}),input,settings);
      expect(prs.flatMap(p=>p.cardKeys)).toEqual(cards.map(x=>x.key));
      counts.push(reads/n);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts).toEqual([counts[0],counts[0],counts[0]]);
  }finally{spy.mockRestore();db.close();}
});
