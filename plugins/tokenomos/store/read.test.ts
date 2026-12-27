import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS } from './schema.js';
import { fixture } from './fixture.js';
import { rangeBounds, shiftWindow, summary, threadCosts, costSum, costSumSpans, compactionEstimate, compactionsInRange, topThreads, backfillProgress, deliveryUsage, status, type Effect } from './read.js';
import { createStore } from './write.js';
import { RECOVERED, ESTIMATED, type UsageRow } from '../contract.js';
import { recordStatements } from './statements.js';

const HOUR=3_600_000, now=+new Date(2026,10,15,12), overrides={ 'claude-sonnet-5-5': { input: 2,output: 10,cacheRead: 0.1,cacheWriteShort: 2.5,cacheWriteLong: 4 } };
let db: Database.Database;
beforeEach(() => { db=new Database(':memory:'); for (const sql of MIGRATIONS) db.exec(sql); });
afterEach(() => db.close());
function row(key: string, extra: Partial<UsageRow>={}): UsageRow {
  return { key,ts: now-HOUR,threadId: 'a',projectId: 'p',provider: 'claude-code',model: 'claude-sonnet-5-5',tier: 'standard',tierRaw: '',promptTokens: 150,band: 0,conv: '',freshIn: 100,cacheRead: 50,cacheWriteShort: 10,cacheWriteLong: 20,output: 5,reasoning: 0,turnId: null,source: 'claude-file',flags: 0,...extra };
}
const opts = { range: 'week' as const,by: 'provider' as const,now,overrides,referenceModel: 'claude-sonnet-5-5',includeOutsideBb: false };
const note = (id: string,parent='',owner='') => db.prepare('INSERT INTO threads(id,parent_id,lifecycle_owner_id,title) VALUES (?,?,?,?)').run(id,parent,owner,id);

it('has 24/7/30/13 buckets, exact totals and share, previous coverage and outside filtering', () => {
  const store=createStore(db); store.applyRows([row('a'),row('out',{ projectId: '~outside' })]);
  for (const [range,n] of [['day',24],['week',7],['month',30],['3m',13]] as const) expect(summary(db,{ ...opts,range }).buckets).toHaveLength(n);
  const s=summary(db,opts);
  expect(s.totals.usd).toBeCloseTo((200+5+25+80+50)/1e6);
  expect(s.totals.tokens).toEqual({ freshIn: 100,cacheRead: 50,cacheWrite: 30,output: 5 });
  expect(s.cacheReadShare).toBeCloseTo(50/180); expect(s.previous).toBeNull();
  expect(summary(db,{ ...opts,includeOutsideBb: true }).totals.usd).toBeCloseTo(s.totals.usd!*2);
  store.applyRows([row('old',{ ts: s.from-20*24*HOUR })]);
  expect(summary(db,opts).previous?.usd).toBe(0);
});
it('includes the current partial hour and uses inclusive now for every range', () => {
  const at=now+HOUR/2, store=createStore(db);
  // Yesterday 13:00 and 12:00, two days back, and the next hour; the current row at 12:30 today.
  store.applyRows([row('first',{ts:now-23*HOUR}),row('current',{ts:at,flags:ESTIMATED}),row('previous',{ts:now-24*HOUR}),row('old',{ts:now-48*HOUR}),row('future',{ts:now+HOUR})]);
  note('a');
  for (const range of ['day','week','month','3m'] as const) {
    const b=rangeBounds(range,at), s=summary(db,{...opts,range,now:at});
    expect(b.to).toBe(at); expect(s.to).toBe(at);
    expect(b.previousTo-b.previousFrom).toBe(at-b.from);
    if (range!=='day') expect(b.starts.at(-1)).toBe(+new Date(2026,10,range==='3m' ? 9 : 15));
    if (range!=='day') expect(s.buckets.at(-1)?.series['claude-code'].tokens.freshIn).toBe(range==='3m' ? 400 : 100);
  }
  // Day is today since local midnight: only the 12:30 row; yesterday up to 12:30 holds the 12:00 row, not the 13:00 one.
  const s=summary(db,{...opts,range:'day',now:at});
  expect(s.from).toBe(+new Date(2026,10,15)); expect(s.buckets).toHaveLength(24);
  expect(s.totals.tokens.freshIn).toBe(100); expect(s.totals.estimated).toBe(true);
  expect(s.previous?.tokens.freshIn).toBe(100);
  expect(topThreads(db,'day',0,50,overrides,at).items[0].rangeCost.tokens.freshIn).toBe(100);
  // Day equals today's bucket of the week, by provider and in total.
  const week=summary(db,{...opts,range:'week',now:at});
  expect(s.totals.usd).toBeCloseTo(Object.values(week.buckets.at(-1)!.series).reduce((n,c)=>n+(c.usd ?? 0),0));
  expect(s.totals.tokens.freshIn).toBe(week.buckets.at(-1)!.series['claude-code'].tokens.freshIn);
  db.prepare('INSERT INTO compactions(id,thread_id,at) VALUES (?,?,?)').run('current','a',at);
  db.prepare('INSERT INTO compactions(id,thread_id,at) VALUES (?,?,?)').run('future','a',at+1);
  expect(compactionsInRange(db,'day',overrides,at).items.map(i=>i.id)).toEqual(['current']);
});
it('keeps models above one percent and preserves unknown, recovered and estimated flags', () => {
  const store=createStore(db);
  const models=['claude-sonnet-5-5','claude-opus-5-5','claude-haiku-5-5','claude-sonnet-5','claude-opus-5','claude-haiku-4-5'];
  store.applyRows(Array.from({ length: 6 },(_,i) => row(`m${i}`,{ model:models[i],freshIn: (i+1)*1000 })));
  const os=Object.fromEntries(Array.from({ length: 6 },(_,i) => [models[i],overrides['claude-sonnet-5-5']]));
  const s=summary(db,{ ...opts,by:'model',overrides:os });
  expect(s.breakdown.map(b => b.key).sort()).toEqual([...models].sort());
  expect(s.buckets.flatMap(b => Object.values(b.series)).reduce((n,c) => n+(c.usd ?? 0),0)).toBeCloseTo(s.totals.usd!);
  store.applyRows([row('unknown',{ model:'unpriced',flags:RECOVERED|ESTIMATED })]);
  const u=summary(db,opts); expect(u.totals.partial).toBe(true); expect(u.totals.estimated).toBe(true);
  expect(u.breakdown.find(b => b.key==='claude-code')?.cost.partial).toBe(true);
  db.exec('DELETE FROM usage_hourly'); store.applyRows([row('unknown-only',{ model:'unpriced' })]);
  expect(summary(db,opts).totals.usd).toBeNull();
});
it('retains a significant fourth model and lists unpriced and tiny models in Other', () => {
  const names = ['claude-sonnet-5-5','claude-opus-5-5','claude-haiku-5-5','claude-sonnet-5','claude-opus-5'];
  const os = Object.fromEntries(names.map(m => [m, overrides['claude-sonnet-5-5']]));
  createStore(db).applyRows([...names.map((model,i) => row(`share${i}`, { model, freshIn: [400000,300000,260000,30000,100][i], cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0 })), row('unpriced-member',{model:'unpriced',freshIn: 100})]);
  const s = summary(db,{...opts,by:'model',overrides:os});
  expect(s.breakdown.map(b => b.key)).toContain(names[3]);
  const other = s.breakdown.find(b => b.key === 'other:claude-code')!;
  expect(other.members?.map(m => m.model)).toEqual([names[4], 'unpriced']);
  expect(other.members?.find(m => m.model === 'unpriced')?.cost.usd).toBeNull();
  expect(other.cost.partial).toBe(true);
});
it('caps named models at ten, breaking equal-cost ties by name', () => {
  const names = Array.from({length: 12}, (_,i) => `claude-sonnet-5-5-${String(20260101+i)}`);
  const os = overrides;
  createStore(db).applyRows(names.map((model,i) => row(`cap${i}`, { model, freshIn: 1000 })));
  const result = summary(db,{...opts,by:'model',overrides:os});
  expect(result.breakdown.filter(b => !b.key.startsWith('other:')).map(b => b.key).sort()).toEqual(names.slice(0,10));
  expect(result.breakdown.find(b => b.key==='other:claude-code')?.members?.map(m => m.model)).toEqual(names.slice(10));
});
it('includes the exact one percent boundary across scales, but excludes values below it', () => {
  const names = ['claude-sonnet-5-5','claude-opus-5-5','claude-haiku-5-5','claude-sonnet-5'];
  const os = Object.fromEntries(names.map(m => [m, overrides['claude-sonnet-5-5']]));
  for (const scale of [11, 23, 71, 150]) {
    db.exec('DELETE FROM usage_hourly');
    createStore(db).applyRows(names.map((model,i) => row(`boundary${scale}-${i}`, { model, freshIn: [50,30,19,1][i]! * scale, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0 })));
    expect(summary(db,{...opts,by:'model',overrides:os}).breakdown.map(b => b.key)).toContain(names[3]);
  }
  db.exec('DELETE FROM usage_hourly');
  createStore(db).applyRows(names.map((model,i) => row(`below${i}`, { model, freshIn: [5000,3000,1901,99][i], cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0 })));
  expect(summary(db,{...opts,by:'model',overrides:os}).breakdown.find(b => b.key==='other:claude-code')?.members?.map(m => m.model)).toEqual([names[3]]);
});
it('separates the same named model across providers', () => {
  createStore(db).applyRows([row('same-a',{provider:'claude-code'}),row('same-b',{provider:'codex',freshIn:200})]);
  const result = summary(db,{...opts,by:'model'});
  expect(result.breakdown.map(b => [b.key,b.label,b.provider]).sort()).toEqual([
    ['claude-code:claude-sonnet-5-5','claude-sonnet-5-5','claude-code'],
    ['codex:claude-sonnet-5-5','claude-sonnet-5-5','codex'],
  ]);
  expect(result.breakdown.reduce((sum,b) => sum+(b.cost.usd ?? 0),0)).toBeCloseTo(result.totals.usd!);
});
it('uses the new reference default without changing equal-rate savings', async () => {
  const { SETTINGS } = await import('../settings.js');
  expect(SETTINGS.referenceModel.default).toBe('claude-sonnet-5-6');
  createStore(db).applyRows([row('local-reference',{provider:'local-models',model:'local-model'})]);
  const a=summary(db,{...opts,overrides:{},referenceModel:'claude-sonnet-5-5'});
  const b=summary(db,{...opts,overrides:{},referenceModel:SETTINGS.referenceModel.default});
  expect(b.localSavings.usd).toBe(a.localSavings.usd);
  expect(b.buckets.map(x => x.localSavedUsd)).toEqual(a.buckets.map(x => x.localSavedUsd));
});
it('computes local reference savings', () => {
  createStore(db).applyRows([row('l',{ provider:'local-models',model:'a-local-model' })]);
  expect(summary(db,opts).totals).toMatchObject({ usd:0,partial:false,estimated:false });
  expect(summary(db,opts).localSavings).toMatchObject({ usd: 0.00036,tokens:185,referenceModel:'claude-sonnet-5-5',partial:false });
});
it('walks both edges with cycles, skips unknown ids and deduplicates sums', () => {
  note('a','c'); note('b','a'); note('c','','b'); note('d','a','b');
  createStore(db).applyRows(['a','b','c','d'].map(id => row(id,{ threadId:id })));
  const r=threadCosts(db,['a','missing'],true,overrides);
  expect(r.threads).toHaveLength(1); expect(r.threads[0].descendantCount).toBe(3);
  expect(r.threads[0].total.tokens.freshIn).toBe(400); expect(r.threads[0].total.partial).toBe(true);
  expect(r.threads[0].updatedAt).toBe(now-HOUR);
  expect(costSum(db,['a','b'],true,overrides)).toMatchObject({ threadCount:4,cost:{ tokens:{ freshIn:400 } } });
  expect(costSum(db,['missing'],true,overrides).cost.partial).toBe(true);
  db.prepare('INSERT INTO thread_cov(thread_id,partial) VALUES (?,1)').run('b');
  expect(threadCosts(db,['a'],true,overrides).threads[0].total.partial).toBe(true);
  expect(threadCosts(db,['a'],false,overrides).threads[0].total.tokens.freshIn).toBe(100);
  expect(topThreads(db,'week',0,2,overrides,now)).toMatchObject({ hasMore:true,items:[{ threadId:'a' },{ threadId:'b' }] });
});
it('prices local calls at the reference model per bucket, outside the spend', () => {
  createStore(db).applyRows([row('cloud'),row('local',{ provider:'local-models',model:'local-qwen' })]);
  const s=summary(db,opts), hit=s.buckets.filter(b => b.localSavedUsd);
  expect(hit).toHaveLength(1); expect(hit[0].localSavedUsd).toBeCloseTo(s.localSavings.usd!);
  expect(hit[0].series['local-models'].usd).toBe(0);
});
it('keeps local tool usage free in mixed lifetime totals', () => {
  note('a');
  createStore(db).applyRows([row('cloud'),row('local',{ provider:'local-models',model:'local-qwen' })]);
  const s=costSum(db,['a'],false,overrides);
  expect(s.cost).toMatchObject({ usd:0.00036,partial:false,tokens:{ freshIn:200 } });
  expect(threadCosts(db,['a'],false,overrides).threads[0].own).toEqual(s.cost);
});
describe('shiftWindow', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('moves both ends by whole local days, across the October clock change too', () => {
    vi.stubEnv('TZ', 'Europe/Nicosia');
    const window = { from: +new Date(2026, 10, 1), to: +new Date(2026, 10, 1, 12) };
    for (const [range, days] of [['day', 1], ['week', 7], ['month', 30], ['3m', 91]] as const) for (const k of [1, 2]) {
      expect(shiftWindow(window, range, k), `${range} ${k}`).toEqual({ from: +new Date(2026, 10, 1 - k * days), to: +new Date(2026, 10, 1 - k * days, 12) });
    }
    // Clocks went back on 25 October: noon stays noon, so the distance is not a whole number of days.
    expect(new Date(shiftWindow(window, 'week', 1).from).toISOString()).toBe('2026-10-24T21:00:00.000Z');
  });
});

describe('costs.sum with spans', () => {
  const o = { overrides, now, rawRetentionDays: 30 };
  const fresh = (r: ReturnType<typeof costSumSpans>) => r.cost.tokens.freshIn;
  it('counts only calls inside the spans, each once across overlapping spans', () => {
    note('a');
    createStore(db).applyRows([row('in',{ ts: now-3*HOUR }),row('out',{ ts: now-10*HOUR }),row('late',{ ts: now-HOUR/2 })]);
    const r=costSumSpans(db,[{ threadId:'a',from:now-4*HOUR,to:now-2*HOUR },{ threadId:'a',from:now-5*HOUR,to:now-3*HOUR+1 }],false,o);
    expect(fresh(r)).toBe(100); expect(r).toMatchObject({ threadCount:1,updatedAt:now-3*HOUR,cost:{ partial:false,estimated:false } });
    expect(fresh(costSumSpans(db,[{ threadId:'a',from:now-4*HOUR,to:null }],false,o))).toBe(200);
    expect(costSumSpans(db,[{ threadId:'a',from:now-9*HOUR,to:now-8*HOUR }],false,o)).toMatchObject({ threadCount:0,cost:{ usd:0 } });
  });
  it('limits a descendant to the union of its roots\' spans and dedupes it', () => {
    note('r1'); note('r2'); note('c','r1'); db.prepare("UPDATE threads SET lifecycle_owner_id='r2' WHERE id='c'").run();
    createStore(db).applyRows([row('c1',{ threadId:'c',ts:now-3*HOUR }),row('c2',{ threadId:'c',ts:now-6*HOUR }),row('c3',{ threadId:'c',ts:now-9*HOUR })]);
    const r=costSumSpans(db,[{ threadId:'r1',from:now-4*HOUR,to:now-2*HOUR },{ threadId:'r2',from:now-7*HOUR,to:now-2*HOUR }],true,o);
    expect(fresh(r)).toBe(200); expect(r.threadCount).toBe(1);
    expect(fresh(costSumSpans(db,[{ threadId:'r1',from:now-4*HOUR,to:now-2*HOUR }],false,o))).toBe(0);
  });
  it('uses hourly rollups past raw retention, marking a cut hour estimated', () => {
    note('a'); const old=now-40*86_400_000;
    createStore(db).applyRows([row('old',{ ts: old+10*60_000 })]);
    db.prepare('DELETE FROM usage_raw').run();
    expect(costSumSpans(db,[{ threadId:'a',from:old,to:old+HOUR }],false,o)).toMatchObject({ threadCount:1,cost:{ estimated:false } });
    expect(costSumSpans(db,[{ threadId:'a',from:old+30*60_000,to:old+HOUR }],false,o)).toMatchObject({ threadCount:1,cost:{ estimated:true } });
    expect(costSumSpans(db,[{ threadId:'a',from:now-300*86_400_000,to:old+HOUR }],false,o).cost.partial).toBe(false);
  });
  it('breaks the total down per thread (descendants included) and per model, both forms', () => {
    note('r'); note('c','r');
    createStore(db).applyRows([row('s1',{ threadId:'r',ts:now-3*HOUR }),row('s2',{ threadId:'r',ts:now-3*HOUR,model:'claude-opus-5-5' }),row('o1',{ threadId:'r',ts:now-3*HOUR,model:'claude-opus-5-5' }),
      row('l1',{ threadId:'c',ts:now-3*HOUR,provider:'local-models',model:'qwen3' })]);
    const check = (r: { cost: { usd: number | null }; threads?: { threadId: string; title: string; model: string; cost: { usd: number | null } }[]; models?: { model: string; calls: number }[] }) => {
      expect(r.threads!.map(t => [t.threadId,t.title,t.model])).toEqual([['r','r','claude-opus-5-5'],['c','c','qwen3']]);
      expect(r.threads!.reduce((s,t) => s+(t.cost.usd ?? 0),0)).toBeCloseTo(r.cost.usd!);
      expect(r.models!.map(m => [m.model,m.calls])).toEqual([['claude-opus-5-5',2],['claude-sonnet-5-5',1],['qwen3',1]]);
    };
    check(costSumSpans(db,[{ threadId:'r',from:now-4*HOUR,to:null }],true,{ ...o,breakdown:true }));
    check(costSum(db,['r'],true,overrides,true));
    expect(costSum(db,['r'],true,overrides)).not.toHaveProperty('threads');
  });
  it('marks an unknown root partial', () => {
    expect(costSumSpans(db,[{ threadId:'missing',from:0,to:null }],false,o)).toMatchObject({ threadCount:0,cost:{ partial:true } });
  });
});
const effect: Effect = { model:'claude-sonnet-5-5',tier:'standard',band:0,calls_hit:2,calls_miss:1,calls_cross:0,first_gap_hit:1,overhead_fresh_in:10,overhead_cache_read:20,overhead_cache_write:30,overhead_output:40 };
it('prices hit/miss, rewrite and overhead by hand, keeps negative and cross savings', () => {
  const c={ before_tokens:1000,after_tokens:200,own_cost_known:1,before_known:1,after_known:1 };
  // gross 800*(2*.1+4)=3360; rewrite 200*3.9=780; overhead 20+2+75+400=497.
  expect(compactionEstimate([effect],c,overrides)).toEqual({ usd:(3360-780-497)/1e6,tokens:2400,partial:false,excludesOwnCost:false });
  expect(compactionEstimate([{ ...effect,calls_hit:0,calls_miss:0 }],c,overrides).usd).toBeLessThan(0);
  expect(compactionEstimate([{ ...effect,calls_cross:2 }],{ ...c,own_cost_known:0 },overrides)).toMatchObject({ partial:true,tokens:4000,excludesOwnCost:true });
});
it('compaction estimates survive raw expiry', () => {
  createStore(db).applyRows([row('raw')]);
  db.prepare('INSERT INTO compactions(id,thread_id,at,before_tokens,after_tokens,own_cost_known) VALUES (?,?,?,?,?,?)').run('c','a',now-HOUR,1000,200,1);
  db.prepare("UPDATE compactions SET before_known=1,after_known=1 WHERE id='c'").run();
  db.prepare(`INSERT INTO compaction_effect(compaction_id,${Object.keys(effect).join(',')}) VALUES (${Array(Object.keys(effect).length+1).fill('?').join(',')})`).run('c',...Object.values(effect));
  const before=compactionsInRange(db,'week',overrides,now);
  db.exec('DELETE FROM usage_raw');
  expect(compactionsInRange(db,'week',overrides,now)).toEqual(before);
  expect(summary(db,opts).compactionSavings).toEqual(before.items[0].saving);
});
describe.skipIf(process.env.TOKENOMOS_SKIP_PERF==='1')('performance', () => {
  it('meets summary and 200-thread descendant budgets on a disk fixture', () => {
    const dir=mkdtempSync(join(tmpdir(),'tokenomos-perf-')), perfDb=new Database(join(dir,'fixture.db'));
    try {
      fixture(perfDb,now);
      const median=(f:()=>unknown) => { f(); const times=Array.from({ length:5 },() => { const t=performance.now(); f(); return performance.now()-t; }).sort((a,b) => a-b); return times[2]; };
      const summaryMs=median(() => summary(perfDb,{ ...opts,range:'3m',overrides:{} }));
      const projectMs=median(() => summary(perfDb,{ ...opts,range:'3m',overrides:{},projectId:'' }));
      const threadsMs=median(() => threadCosts(perfDb,Array.from({ length:200 },(_,i) => `t${i*15}`),true));
      process.stdout.write(`Tokenomos perf median: summary 3m ${summaryMs.toFixed(2)} ms; project summary 3m ${projectMs.toFixed(2)} ms; costs.threads 200 ${threadsMs.toFixed(2)} ms\n`);
      expect(summaryMs).toBeLessThan(60); expect(projectMs).toBeLessThan(60); expect(threadsMs).toBeLessThan(100);
    } finally { perfDb.close(); rmSync(dir,{ recursive:true,force:true }); }
  });
});

it('returns no money estimate when either compaction size is unknown',()=>{
 for(const [id,before,after] of [['before',0,1],['after',1,0]] as const) {
 db.prepare('INSERT INTO compactions(id,thread_id,at,before_tokens,after_tokens,before_known,after_known) VALUES (?,?,?,?,?,?,?)').run(id,'a',now,40000,10000,before,after);
 }
 expect(compactionsInRange(db,'day',overrides,now).items.map(c=>c.saving.usd)).toEqual([null,null]);
});

it('returns hand-priced KPIs, mix, project filters and local weekday/hour cells', () => {
  const tz=process.env.TZ; process.env.TZ='America/New_York';
  try {
    const at=Date.UTC(2026,10,16,1,30); // Sunday 20:30 locally.
    const store=createStore(db);
    store.applyRows([row('one',{ts:at-HOUR,reasoning:3}),row('two',{ts:at-HOUR,threadId:'b',freshIn:300}),
      row('ignored',{ts:at-HOUR,projectId:'q',freshIn:9999,flags:RECOVERED|ESTIMATED})]);
    const s=summary(db,{...opts,range:'day',now:at,projectId:'p'});
    expect(s.kpis).toMatchObject({spendUsd:0.00112,spendPrevUsd:null,tokens:570,tokensPrev:null,calls:2,callsPrev:null,threads:2,
      perCallUsd:0.00056,estimated:false,partial:false});
    expect(s.kpis.medianThreadUsd).toBeCloseTo(0.00056,10);
    expect(s.kpis.cacheHitRate).toBeCloseTo(100/560);
    for (const [i,component,tokens,usd,rate] of [[0,'freshIn',400,0.0008,2],[1,'cacheWrite',60,0.00021,3.5],
      [2,'cacheRead',100,0.00001,0.1],[3,'output',10,0.0001,10]] as const) {
      expect(s.mix.rows[i]).toMatchObject({component,tokens});
      expect(s.mix.rows[i].usd).toBeCloseTo(usd,10); expect(s.mix.rows[i].usdPerMTok).toBeCloseTo(rate);
    }
    expect(s.mix.reasoningTokens).toBe(3);
    const cell={weekday:6,hour:19,usd:0.00112,tokens:570,calls:2};
    expect(s.heatmap).toEqual({cells:[cell],busiest:cell});
    expect(s.buckets.flatMap(b=>Object.values(b.series)).reduce((n,c)=>n+c.calls,0)).toBe(2);
    expect(s.breakdown[0].calls).toBe(2);
    store.applyRows([row('coverage',{ts:s.from-48*HOUR}),row('prev',{ts:s.from-12*HOUR})]);
    expect(summary(db,{...opts,range:'day',now:at,projectId:'p'}).kpis).toMatchObject({spendPrevUsd:0.00036,tokensPrev:185,callsPrev:1});
    expect(summary(db,{...opts,now:at,projectId:'missing'})).toMatchObject({kpis:{tokens:0,calls:0,threads:0,medianThreadUsd:null,perCallUsd:null,cacheHitRate:null},heatmap:{cells:[],busiest:null}});
  } finally { if(tz===undefined) delete process.env.TZ; else process.env.TZ=tz; }
});
it('keeps unknown mix costs null and computes an odd median from priced thread spends',()=>{
  const store=createStore(db);
  store.applyRows([row('unknown',{model:'unpriced'})]);
  const u=summary(db,opts);
  expect(u.mix.rows.every(r=>r.usd===null && r.usdPerMTok===null)).toBe(true);
  expect(u.kpis).toMatchObject({medianThreadUsd:null,perCallUsd:null,partial:true});
  store.applyRows([row('b',{threadId:'b'}),row('c',{threadId:'c',freshIn:200}),row('d',{threadId:'d',freshIn:300})]);
  expect(summary(db,opts).kpis.medianThreadUsd).toBeCloseTo(0.00056);
});
it('ranks range spend and returns lifetime costs and descendants across both edges',()=>{
  note('a'); note('b','a'); note('c','','a'); note('d','b','c'); note('q');
  db.exec("UPDATE threads SET project_id='p'; UPDATE threads SET project_id='q' WHERE id='q'");
  createStore(db).applyRows([row('a'),row('b',{threadId:'b',freshIn:200}),row('c',{threadId:'c'}),
    row('d',{threadId:'d'}),row('old',{ts:now-40*24*HOUR,freshIn:1000}),
    row('q',{threadId:'q',projectId:'q',freshIn:9000})]);
  const r=topThreads(db,'week',0,50,overrides,now,'p',new Map([['p','Project P']]));
  expect(r.items.map(i=>i.threadId)).toEqual(['b','a','c','d']);
  expect(r.items.find(i=>i.threadId==='a')).toMatchObject({calls:1,tokens:185,rangeCost:{usd:0.00036},model:'claude-sonnet-5-5',
    projectName:'Project P',childCount:3,own:{tokens:{freshIn:1100}},total:{tokens:{freshIn:1500}}});
  db.prepare('INSERT INTO compactions(id,thread_id,at) VALUES (?,?,?)').run('p','a',now);
  db.prepare('INSERT INTO compactions(id,thread_id,at) VALUES (?,?,?)').run('q','q',now);
  expect(compactionsInRange(db,'week',overrides,now,'p').items.map(i=>i.id)).toEqual(['p']);
  expect(summary(db,{...opts,projectId:'p'}).compactionSavings.partial).toBe(true);
});

it('prices mix by model, tier and long-context band and picks the most-called model',()=>{
  note('a');
  createStore(db).applyRows([row('normal'),row('fast',{model:'gpt-6.1-sol',tier:'fast',band:2}),
    row('fast2',{model:'gpt-6.1-sol',tier:'fast',band:2})]);
  const s=summary(db,opts);
  // Sonnet + two long-context fast Sol calls: input 2+2*8, read .1+2*.4, writes (25+80)+2*(100+400), output 50+2*150.
  for(const [i,usd] of [[0,0.0018],[1,0.001105],[2,0.000045],[3,0.00035]] as const) expect(s.mix.rows[i].usd).toBeCloseTo(usd,10);
  expect(topThreads(db,'week',0,50,overrides,now).items[0]).toMatchObject({model:'gpt-6.1-sol',calls:3,tokens:555});
  expect(s.mix.rows.reduce((n,r)=>n+(r.usd??0),0)).toBeCloseTo(s.totals.usd!,10);
});

// Statements run by `read`, with the rows each returned.
function trace<T>(read: () => T) {
  const prepare=db.prepare.bind(db), seen: { sql: string; rows: number }[]=[];
  const spy=vi.spyOn(db,'prepare').mockImplementation(((sql: string) => {
    const statement=prepare(sql);
    for (const method of ['all','get'] as const) {
      const run=statement[method].bind(statement);
      statement[method]=((...args: unknown[]) => { const out=run(...args); seen.push({ sql: sql.replace(/\s+/g,' '),rows: Array.isArray(out) ? out.length : Number(out!==undefined) }); return out; }) as never;
    }
    return statement;
  }) as typeof db.prepare);
  try { return { value: read(),seen }; } finally { spy.mockRestore(); }
}
const progress = (done: boolean,processedThreads=3) => db.prepare("INSERT OR REPLACE INTO cursor VALUES ('backfill-progress',?)").run(JSON.stringify({ processedThreads,totalThreads: 9,done,startedAt: 1 }));
it('reads the import progress with one point read, whether absent, running or finished',()=>{
  expect(backfillProgress(db)).toEqual({ processedThreads: 0,totalThreads: 0,done: false,startedAt: null });
  progress(false);
  const running=trace(() => backfillProgress(db));
  expect(running.value).toEqual({ processedThreads: 3,totalThreads: 9,done: false,startedAt: 1 });
  expect(running.seen.map(q => q.sql)).toEqual(["SELECT value FROM cursor WHERE name='backfill-progress'"]);
  progress(true,9);
  expect(backfillProgress(db)).toMatchObject({ processedThreads: 9,done: true });
});
it('derives delivery completeness from the progress and source states alone',async()=>{
  createStore(db).applyRows([row('a')]);
  const reasons=async(priceOverridesError?: string) => (await deliveryUsage(db,'p',new Map(),now-2*HOUR,now,{ now,rawRetentionDays: 30,overrides,priceOverridesError })).reasons;
  expect(await reasons()).toEqual(['backfill_incomplete']);
  progress(false); expect(await reasons()).toEqual(['backfill_incomplete']);
  progress(true); expect(await reasons()).toEqual([]);
  expect(await reasons('Invalid priceOverrides')).toEqual(['price_overrides_invalid']);
  const source=(id: string,state: string) => db.prepare('INSERT OR REPLACE INTO source_status(source,state) VALUES (?,?)').run(id,state);
  // Services that are not usage sources never counted.
  source('compactions','error'); source('scheduler','error'); expect(await reasons()).toEqual([]);
  // Without a source_status row the threads' state stands in; a row wins over it.
  db.prepare("INSERT INTO thread_source(thread_id,source,state) VALUES ('a','claude-file','degraded')").run();
  expect(await reasons()).toEqual(['ingestion_incomplete']);
  source('claude-file','ok'); expect(await reasons()).toEqual([]);
  source('agy-log','error'); expect(await reasons()).toEqual(['ingestion_incomplete']);
  expect(status(db).sources.find(s => s.id==='agy-log')?.state).toBe('error');
  source('agy-log','degraded'); expect(await reasons()).toEqual(['ingestion_incomplete']);
  source('agy-log','partial'); expect(await reasons()).toEqual([]);
  const statements: string[]=[];
  const prepare=db.prepare.bind(db);
  const spy=vi.spyOn(db,'prepare').mockImplementation(((sql: string) => { statements.push(sql.replace(/\s+/g,' ')); return prepare(sql); }) as typeof db.prepare);
  await reasons(); spy.mockRestore();
  expect(statements.filter(sql => /COUNT\(|GROUP BY source FROM usage_raw|FROM usage_raw GROUP BY/.test(sql))).toEqual([]);
  // The two usage pages and three diagnostic reads.
  expect(statements).toHaveLength(5);
});
it('returns the list behind the overall saving from one read of events and effects',()=>{
  note('p1'); note('p2'); db.exec("UPDATE threads SET project_id=id");
  const event=db.prepare('INSERT INTO compactions(id,thread_id,at,before_tokens,after_tokens,before_known,after_known,own_cost_known) VALUES (?,?,?,1000,200,1,1,1)');
  const effect=db.prepare('INSERT INTO compaction_effect(compaction_id,model,calls_hit) VALUES (?,?,1)');
  event.run('old','p1',now-2*HOUR); event.run('new','p1',now-HOUR); event.run('other','p2',now-HOUR); event.run('outside','p1',now-9*24*HOUR);
  effect.run('old','claude-sonnet-5-5'); effect.run('other','claude-sonnet-5-5');
  const read=(projectId?: string,prices=overrides) => summary(db,{ ...opts,overrides: prices,compactions: true,...(projectId ? { projectId } : {}) });
  const first=trace(() => read('p1'));
  const list=compactionsInRange(db,'week',overrides,now,'p1').items;
  expect(first.value.compactions).toEqual(list);
  expect(list.map(i => i.id)).toEqual(['new','old']);
  const rows=(table: RegExp) => first.seen.filter(q => table.test(q.sql)).map(q => q.rows);
  expect(rows(/^SELECT c\.\*/)).toEqual([2]);
  expect(rows(/^SELECT e\.\* FROM compaction_effect/)).toEqual([1]);
  expect(first.value.compactionSavings).toEqual({ usd: list.reduce((n,i) => n+(i.saving.usd ?? 0),0),tokens: 800,partial: false,excludesOwnCost: false });
  // A late effect and new prices show on the next read; an unpriced model leaves the total incomplete.
  effect.run('new','example-unknown-model');
  const late=read('p1');
  expect(late.compactions![0]!.saving).toMatchObject({ usd: null,tokens: 800,partial: true });
  expect(late.compactionSavings).toMatchObject({ tokens: 1600,partial: true });
  const dearer={ 'claude-sonnet-5-5': { ...overrides['claude-sonnet-5-5'],cacheRead: 0.2 } };
  expect(read('p1',dearer).compactionSavings.usd).toBeCloseTo(first.value.compactionSavings.usd!*2);
  expect(read('p2').compactions!.map(i => i.id)).toEqual(['other']);
  expect(read().compactions).toHaveLength(3);
  // The CLI asks for no list and gets the same total.
  const plain=summary(db,{ ...opts,projectId: 'p1' });
  expect(plain).not.toHaveProperty('compactions');
  expect(plain.compactionSavings).toEqual(late.compactionSavings);
});

describe('costs.sum spans read in one batch', () => {
  const o={ overrides,now,rawRetentionDays:30 };
  it('keeps sums and details for several spans in an hour, shared descendants and hours past retention', () => {
    const store=createStore(db);
    note('r1'); note('r2','r1'); note('kid','r2'); note('open'); note('old');
    const old=now-60*24*HOUR, call=(key: string,threadId: string,ts: number,freshIn: number,model='claude-sonnet-5-5') => row(key,{ threadId,ts,freshIn,model });
    store.applyRows([call('a','r1',now-3*HOUR+60_000,1),call('b','r1',now-3*HOUR+120_000,2),call('c','r1',now-2*HOUR,4),call('d','r2',now-3*HOUR+60_000,8),call('e','kid',now-90*60_000,16,'unpriced'),
      call('f','open',now-1,32),call('g','old',old+60_000,64),call('h','old',old+40*60_000,128),call('gap','r1',now-3*HOUR+90_000,256)]);
    db.prepare('INSERT INTO thread_cov(thread_id,partial) VALUES (?,1)').run('open');
    const spans=[{ threadId:'r1',from:now-3*HOUR,to:now-3*HOUR+90_000 },{ threadId:'r1',from:now-3*HOUR+90_001,to:now-HOUR },{ threadId:'r2',from:now-3*HOUR,to:now-2*HOUR },
      { threadId:'open',from:now-HOUR,to:null },{ threadId:'old',from:old+30_000,to:old+90_000 },{ threadId:'old',from:old+30*60_000,to:old+50*60_000 }];
    const sum=(descendants: boolean) => costSumSpans(db,spans,descendants,{ ...o,breakdown:true });
    const own=sum(false), all=sum(true);
    // 90 000 ms itself falls in the gap between the first two spans; the old hour counts whole and once.
    expect(own).toMatchObject({ threadCount:4,updatedAt:now-HOUR,cost:{ estimated:true,partial:true,tokens:{ freshIn:1+2+4+8+32+64+128,cacheRead:350 } } });
    expect(all).toMatchObject({ threadCount:5,cost:{ tokens:{ freshIn:1+2+4+8+16+32+64+128 } } });
    expect(all.threads!.map(t => [t.threadId,t.cost.tokens.freshIn,t.cost.partial])).toEqual(expect.arrayContaining([['r1',7,false],['r2',8,false],['kid',16,true],['open',32,true],['old',192,false]]));
    expect(all.models!.map(m => [m.model,m.calls])).toEqual([['claude-sonnet-5-5',7],['unpriced',1]]);
    expect(own.cost.usd).toBeCloseTo(own.threads!.reduce((n,t) => n+t.cost.usd!,0));
  });
  it.each([10,100,500,2000])('reads %s spans with the same few statements', n => {
    const store=createStore(db), spans=Array.from({ length:n },(_,i) => ({ threadId:`t${i}`,from:now-3*HOUR,to:now-500 }));
    for (let i=0;i<n;i++) note(`t${i}`);
    store.applyRows(Array.from({ length:n },(_,i) => [row(`e${i}`,{ threadId:`t${i}`,ts:now-3*HOUR+1 }),row(`w${i}`,{ threadId:`t${i}`,ts:now-HOUR }),row(`l${i}`,{ threadId:`t${i}`,ts:now-600 })]).flat());
    const recorded=recordStatements(db), value=costSumSpans(db,spans,false,o);
    recorded.stop();
    expect(value).toMatchObject({ threadCount:n,cost:{ tokens:{ freshIn:300*n } } });
    // The tree, one read of cut edges, one of whole hours, and coverage.
    expect(recorded.sql).toHaveLength(4);
  });
});

describe('top threads pages', () => {
  const spend=(n: number,project='p') => {
    const store=createStore(db);
    for (let i=0;i<n;i++) note(`t${String(i).padStart(3,'0')}`);
    // Every four threads cost the same, so the id decides their order; odd threads belong to the other project.
    store.applyRows(Array.from({ length:n },(_,i) => row(`k${i}`,{ threadId:`t${String(i).padStart(3,'0')}`,freshIn:1000*(Math.floor(i/4)+1),projectId:i%2 ? 'other' : project })));
    return store;
  };
  const pages=(projectId?: string,size=5) => [0,1,2,3].map(i => topThreads(db,'week',i*size,size,overrides,now,projectId));
  /** How many times `run` groups the whole period to rank threads. */
  const rankingReads=(run: () => unknown) => {
    const recorded=recordStatements(db); run(); recorded.stop();
    return recorded.sql.filter(q => q.includes('GROUP BY thread_id,provider,model,tier,band')).length;
  };
  it('shows four pages of one ranking, ordered like a single list, and follows data, prices, project and period', () => {
    const store=spend(22);
    const whole=topThreads(db,'week',0,50,overrides,now);
    store.applyRows([row('k0',{ threadId:'t000',freshIn:1001 })]); // drops the kept ranking
    let value: ReturnType<typeof pages>=[];
    expect(rankingReads(() => { value=pages(); })).toBe(1);
    expect(value.flatMap(p => p.items.map(t => t.threadId))).toEqual(whole.items.slice(0,20).map(t => t.threadId));
    expect(value.map(p => p.hasMore)).toEqual([true,true,true,true]);
    expect(topThreads(db,'week',20,5,overrides,now)).toMatchObject({ hasMore:false,items:[{ threadId:'t002' },{ threadId:'t003' }] });
    expect(value[0]!.items.map(t => t.threadId)).toEqual(['t020','t021','t016','t017','t018']);
    const other=pages('other',3);
    expect(other.flatMap(p => p.items.map(t => t.threadId))).toEqual(pages(undefined,22)[0]!.items.filter(t => Number(t.threadId.slice(1))%2).map(t => t.threadId));
    store.applyRows([row('lead',{ threadId:'t001',projectId:'other',freshIn:1_000_000 })]);
    expect(pages()[0]!.items[0]).toMatchObject({ threadId:'t001',calls:2 });
    expect(pages('other')[0]!.items[0]!.threadId).toBe('t001');
    expect(topThreads(db,'week',0,1,{ 'claude-sonnet-5-5':{ input:0,output:0,cacheRead:0,cacheWriteShort:0,cacheWriteLong:0 } },now).items[0]!.threadId).toBe('t000');
    expect(topThreads(db,'week',0,50,overrides,now+8*24*HOUR).items).toEqual([]);
  });
  it('keeps a bounded number of rankings', () => {
    spend(8);
    const read=(projectId: string) => rankingReads(() => topThreads(db,'week',0,5,overrides,now,projectId));
    expect(['a','b','c','d'].map(read)).toEqual([1,1,1,1]);
    expect(['a','b','c','d'].map(read)).toEqual([0,0,0,0]);
    expect([read('e'),read('a')]).toEqual([1,1]);
  });
});
