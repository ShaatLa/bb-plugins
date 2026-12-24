import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
import { MIGRATIONS } from './store/schema.js';
import { economics } from './delivery.js';

it('measures a project-sized delivery read',async()=>{
  const db=new Database(':memory:'); for(const sql of MIGRATIONS) db.exec(sql);
  const now=Date.parse('2026-12-24T00:00:00Z'), day=86_400_000, from=now-14*day, iso=(n:number)=>new Date(n).toISOString();
  db.prepare('INSERT INTO cursor(name,value) VALUES (?,?)').run('backfill-progress',JSON.stringify({done:true,processedThreads:1000,totalThreads:1000,startedAt:now}));
  const raw=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,fresh_in) VALUES (?,?,?,?,?,?,?)"),turn=db.prepare('INSERT INTO turns(thread_id,turn_id,started_at,completed_at) VALUES (?,?,?,?)');
  const cards=Array.from({length:1000},(_,i)=>({key:`EXA-${i+1}`,title:'Example',type:'task',closedAt:null,outcome:null,statuses:[{status:'todo',from:iso(now-30*day),to:iso(from-1000)},{status:'planning',from:iso(from-1000),to:null}],sessions:Array.from({length:4},(_,j)=>({threadId:`thr_${i}_${j}`,role:j===0?'impl':null,spans:[{from:iso(from-1000),to:iso(from+95000)},{from:iso(from+95000),to:null}]})),reviews:[],prs:[],gaps:[]}));
  db.transaction(()=>{for(let i=0;i<1000;i++){for(let j=0;j<190;j++)raw.run(`${i}-${j}`,from+j*1000,`thr_${i}_${j%4}`,'proj_example','claude-code','claude-sonnet-5-5',100);for(let j=0;j<100;j++)raw.run(`other-${i}-${j}`,from+j*1700,`other_${i}`,'proj_other','claude-code','claude-sonnet-5-5',100);for(let j=0;j<24;j++)turn.run(`thr_${i}_${j%4}`,`t${j}`,from+j*10000,from+j*10000+5000);}})();
  const sdk={plugins:{list:async()=>({plugins:[{id:'work-board',enabled:true,version:'0.257.0'}]}),callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[{id:'tracker',linkedBbProjectId:'proj_example'}]}:{cards,nextCursor:null}}} as never;
  let ticks=0,maxGap=0,last=performance.now(); const timer=setInterval(()=>{const t=performance.now();maxGap=Math.max(maxGap,t-last);last=t;ticks++;},10); const start=performance.now();
  const result=await economics(db,sdk,{projectId:'tracker',from:iso(from),to:iso(now)},{now,rawRetentionDays:30,rollupRetentionDays:200,overrides:{}});const elapsed=performance.now()-start;maxGap=Math.max(maxGap,performance.now()-last);clearInterval(timer);
  process.stdout.write(`Delivery benchmark: 190000 calls, 100000 other-project calls, 24000 turns, 4000 sessions; elapsed ${elapsed.toFixed(0)}ms; timer ticks ${ticks}; largest observed interval ${maxGap.toFixed(0)}ms\n`);
  expect(result.current.cards).toHaveLength(1000);expect(result.current.roles.find(r=>r.role==='unknown')?.sessions).toBe(3000);expect(elapsed).toBeLessThan(15000);expect(ticks).toBeGreaterThan(0);expect(maxGap).toBeLessThan(500);db.close();
},60000);
