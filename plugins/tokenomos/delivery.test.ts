import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { MIGRATIONS } from './store/schema.js';
import { economics, exportDelivery, trend } from './delivery.js';
import { registerRpc } from './rpc.js';
import { registerCli } from './cli.js';

const D=86_400_000, now=Date.parse('2026-12-24T00:00:00Z'), iso=(n:number)=>new Date(n).toISOString();
const settings={now,rawRetentionDays:30,rollupRetentionDays:200,overrides:{'claude-sonnet-5-5':{input:2}}};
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
  it('gives plugin callers and CLI the same result',async()=>{ const fake=createFakePluginHost({pluginId:'tokenomos',sdk:sdk()});const db=fake.bb.storage.database();fake.bb.storage.migrate(db,MIGRATIONS);const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},rollupRetentionDays:{type:'number',default:200,label:'Rollup'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});registerCli(fake.bb,registerRpc(fake.bb,db,configured),()=>[]);try {const result=await fake.harness.behavior.callRpc('delivery.economics.v1',input,{experimental_caller:{kind:'plugin',pluginId:'other'}});const cli=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.from,'--to',input.to,'--json']);expect(JSON.parse(cli.stdout)).toEqual(result);const reversed=await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.to,'--to',input.from,'--json']);expect(reversed.exitCode).not.toBe(0);}finally{await fake.harness.lifecycle.dispose();} });
});

it('exports allowlisted rows through the CLI and runs the bundled example', async()=>{
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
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
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},rollupRetentionDays:{type:'number',default:200,label:'Rollup'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured),()=>[]);
  const dir=await mkdtemp(join(tmpdir(),'tokenomos-export-'));const out=join(dir,'export');
  try {
    const args=['delivery-export','--project','tracker','--from',input.from,'--to',input.to,'--out',out];
    const result=await fake.harness.behavior.runCli(args);expect(result.exitCode).toBe(0);expect(result.stdout).toBe(out);
    const files=['manifest.json','cards.jsonl','sessions.jsonl','prs.jsonl','spend.jsonl','types.d.ts','example.ts'];
    const content=Object.fromEntries(await Promise.all(files.map(async name=>[name,await readFile(join(out,name),'utf8')])));
    for(const text of Object.values(content)) expect(text).not.toContain(marker);
    const rows=(name:string)=>content[name].trim().split('\n').filter(Boolean).map((line:string)=>JSON.parse(line));
    const cards=rows('cards.jsonl'),sessions=rows('sessions.jsonl'),prs=rows('prs.jsonl'),spend=rows('spend.jsonl');
    expect(cards).toHaveLength(2);expect(cards[0].reviews.filter((r:{kind:string})=>r.kind==='code')).toHaveLength(3);
    expect(Object.keys(cards[0]).sort()).toEqual(['economics','gaps','key','outcome','reviews','type']);
    expect(Object.keys(sessions[0]).sort()).toEqual(['cardKey','role','spans','threadId']);
    expect(Object.keys(prs[0]).sort()).toEqual(['cardKeys','cost','number','partial','repository','split']);
    expect(Object.keys(spend[0]).sort()).toEqual(['cost','from','hourly','threadId','to']);
    expect(prs.find((p:{number:number})=>p.number===1).cardKeys).toEqual(['EXA-1','EXA-2']);
    expect(spend).toHaveLength(2);expect(spend.find((u:{threadId:string})=>u.threadId==='thr_coord').cost.usd).toBeNull();
    const report=JSON.parse((await fake.harness.behavior.runCli(['delivery-economics','--project','tracker','--from',input.from,'--to',input.to,'--json'])).stdout);
    expect(cards[0].economics.directCost).toEqual(report.current.cards[0].directCost);
    expect(prs[0].cost).toEqual(report.current.prs[0].cost);
    expect(JSON.parse(content['manifest.json']).coverage).toEqual(report.current.coverage);
    const summary=JSON.parse(execFileSync(process.execPath,['--experimental-strip-types',join(out,'example.ts')],{encoding:'utf8'}));expect(summary.cards).toHaveLength(1);
    await writeFile(join(out,'sentinel'),'preserve');expect((await fake.harness.behavior.runCli(args)).exitCode).not.toBe(0);expect(await readFile(join(out,'sentinel'),'utf8')).toBe('preserve');
  } finally {await fake.harness.lifecycle.dispose();await rm(dir,{recursive:true,force:true});}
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
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},rollupRetentionDays:{type:'number',default:200,label:'Rollup'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured),()=>[]);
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

it('paginates tied usage timestamps without skipping or duplicating another project',async()=>{
  const db=fixture();try {
    db.exec('DELETE FROM usage_raw');
    const insert=db.prepare('INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)');
    db.transaction(()=>{for(let i=0;i<2400;i++) insert.run(`row-${i}`,now-D*.75,'thr_a',i%2?'proj_other':'proj_example','claude-code','claude-sonnet-5-5',1000);})();
    const r=await economics(db,sdk(),input,settings);
    expect(r.current.projectSpend?.usd).toBeCloseTo(2.4);
    expect(r.current.directSpend?.usd).toBeCloseTo(2.4);
    expect(r.current.roles[0].sessions).toBe(1);
  }finally{db.close();}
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
  const configured=fake.bb.settings.define({rawRetentionDays:{type:'number',default:30,label:'Raw'},rollupRetentionDays:{type:'number',default:200,label:'Rollup'},referenceModel:{type:'string',default:'claude-sonnet-5-5',label:'Reference'},includeOutsideBb:{type:'boolean',default:false,label:'Outside'},priceOverrides:{type:'string',default:'{}',label:'Overrides'}});
  registerCli(fake.bb,registerRpc(fake.bb,db,configured),()=>[]);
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
