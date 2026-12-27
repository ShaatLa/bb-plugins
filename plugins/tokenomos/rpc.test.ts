import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { describe, expect, it, vi } from 'vitest';
import { registerRpc } from './rpc.js';
import { registerCli } from './cli.js';
import { economics } from './delivery.js';
import { recordedFrom } from './store/read.js';
import { MIGRATIONS } from './store/schema.js';
import { createStore } from './store/write.js';
import type { z } from 'zod';
import { roomV2ResultSchema, roomV2Schema, type limitsGetSchema, type preferredSchema } from './contract.js';

function setup() {
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] } } });
  const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
  const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' }, referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' }, includeOutsideBb:{ type:'boolean',default:false,label:'Outside' }, priceOverrides:{ type:'string',default:'{}',label:'Overrides' } });
  const handlers=registerRpc(bb,db,settings); registerCli(bb,handlers);
  return { bb,harness,db,settings };
}
describe('RPC and CLI', () => {
  it('registers all contract methods, validates writes and rereads settings', async () => {
    const { harness,settings }=setup();
    try {
      for (const [method,input] of Object.entries({ 'costs.threads':{ threadIds:['missing'],includeDescendants:true }, 'costs.sum':{ threadIds:['missing'],includeDescendants:true },summary:{ range:'week',by:'provider' },topThreads:{ range:'week',offset:0,limit:50 },backfill:{},status:{},prices:{},prune:{} })) await expect(harness.behavior.callRpc(method,input)).resolves.toBeDefined();
      await expect(harness.behavior.callRpc('costs.sum',{ spans:[{ threadId:'missing',from:0,to:null }],includeDescendants:true })).resolves.toMatchObject({ threadCount:0,cost:{ partial:true } });
      await expect(harness.behavior.callRpc('costs.sum',{ spans:[{ threadId:'x',from:5,to:1 }],includeDescendants:false })).rejects.toThrow();
      // Other plugins get the public methods only; the refusal names them.
      const asPlugin={ experimental_caller:{ kind:'plugin' as const,pluginId:'example-plugin' } };
      await expect(harness.behavior.callRpc('costs.threads',{ threadIds:['missing'],includeDescendants:true },asPlugin)).resolves.toBeDefined();
      for (const [method,input] of Object.entries({ prune:{},'config.set':{ key:'language',value:'en' },summary:{ range:'week',by:'provider' } }))
        await expect(harness.behavior.callRpc(method,input,asPlugin)).rejects.toThrow(/internal to its page and CLI.*costs\.sum.*limits\.get/);
      await harness.behavior.callRpc('setPriceOverride',{ model:'claude-sonnet-5-5',rates:{ input:7 } });
      expect(JSON.parse((await settings.get()).priceOverrides)['claude-sonnet-5-5'].input).toBe(7);
      await harness.behavior.callRpc('setPriceOverride',{ model:'claude-sonnet-5-5',rates:{ output:17 } });
      expect(JSON.parse((await settings.get()).priceOverrides)['claude-sonnet-5-5']).toEqual({ input:7,output:17 });
      const p=await harness.behavior.callRpc('prices',{}) as { entries:{ model:string; rates:{ input:number } }[] };
      expect(p.entries.find(p => p.model==='claude-sonnet-5-5')?.rates.input).toBe(7);
      await expect(harness.behavior.callRpc('setPriceOverride',{ model:'claude-sonnet-5-5',rates:{ input:100001 } })).rejects.toThrow();
      await harness.behavior.callRpc('setPriceOverride',{ model:'claude-sonnet-5-5',rates:null });
      expect((await settings.get()).priceOverrides).toBe('{}');
    } finally { await harness.lifecycle.dispose(); }
  });
  it('keeps reads available with invalid persisted overrides and reports and clears the error', async () => {
    const { harness,settings }=setup();
    try {
      for (const priceOverrides of ['not json','{"claude-sonnet-5-5":{"input":-1}}']) {
        await settings.experimental_set({ priceOverrides });
        for (const [method,input] of Object.entries({ 'costs.threads':{ threadIds:['missing'],includeDescendants:true }, 'costs.sum':{ threadIds:['missing'],includeDescendants:true },summary:{ range:'day',by:'provider' },topThreads:{ range:'day',offset:0,limit:50 },backfill:{},prices:{},prune:{} })) await expect(harness.behavior.callRpc(method,input)).resolves.toBeDefined();
        const status=await harness.behavior.callRpc('status',{}) as { sources:{ id:string;lastError:string|null;state:string }[] };
        expect(status.sources.find(s => s.id==='priceOverrides')).toMatchObject({ state:'error',lastError:expect.stringContaining('Invalid priceOverrides:') });
        const prices=await harness.behavior.callRpc('prices',{}) as { entries:{ model:string;rates:{input:number};overridden:boolean }[] };
        expect(prices.entries.find(p => p.model==='claude-sonnet-5-5')).toMatchObject({ overridden:false,rates:{input:2} });
      }
      await settings.experimental_set({ priceOverrides:'{}' });
      const status=await harness.behavior.callRpc('status',{}) as { sources:{ id:string }[] };
      expect(status.sources.some(s => s.id==='priceOverrides')).toBe(false);
    } finally { await harness.lifecycle.dispose(); }
  });
  it('joins provider limit windows with the window spend and prints them', async () => {
    const resetsAt=new Date(Date.now()+6*86_400_000).toISOString();
    const rpc=vi.fn(async ({ method }: { method:string }) => method.endsWith('listResources')
      ? { resources:[{ id:'r',providerId:'claude-code',label:'Claude Code',accountKey:'acct' }] }
      : { accountKey:'acct',observedAt:Date.now(),usage:{ status:'ok',planLabel:'Max',windows:[{ kind:'weekly',id:'w',label:'Weekly limit',usedPercent:50,resetsAt,model:null }] } });
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },
      plugins:{ experimental_discoverRpc: async () => [{ pluginId:'provider-claude-code' }],callRpc: rpc } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' },referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' },includeOutsideBb:{ type:'boolean',default:false,label:'Outside' },priceOverrides:{ type:'string',default:'{}',label:'Overrides' },heavyTargetPercent:{ type:'number',default:50,label:'Target' } });
    registerCli(bb,registerRpc(bb,db,settings));
    try {
      const r=await harness.behavior.callRpc('limits',{}) as { heavyModels:string[];accounts:{ windows:{ elapsedShare:number;runsOutAt:number|null;usage:unknown }[] }[] };
      expect(r.heavyModels).toContain('opus');
      expect((r as unknown as { heavyTarget:number|null }).heavyTarget).toBe(0.5);
      expect(r.accounts[0]!.windows[0]).toMatchObject({ runsOutAt:expect.any(Number),usage:{ heavy:{ usd:0,calls:0 },heavyShare:null } });
      expect(r.accounts[0]!.windows[0]!.elapsedShare).toBeCloseTo(1/7);
      await harness.behavior.callRpc('limits',{});
      expect(rpc).toHaveBeenCalledTimes(2); // cached for a minute: one list and one get
      const text=(await harness.behavior.runCli(['limits'])).stdout;
      expect(text).toContain('Weekly limit: 50% used'); expect(text).toContain('runs out');
      expect(text).toContain('target: under 50% of cost');
      await settings.experimental_set({ heavyTargetPercent: 0 });
      expect(await harness.behavior.callRpc('limits',{})).toMatchObject({ heavyTarget:null });
    } finally { await harness.lifecycle.dispose(); }
  });
  it('shows only this machine\'s accounts and shared ones, not another machine\'s login', async () => {
    const scope=(hostId:string) => ({ kind:'host',hostId,hostName:'Mac' });
    const rpc=async ({ method,input }: { method:string;input:{ resourceId?:string } }) => method.endsWith('listResources')
      ? { resources:[{ id:'here',providerId:'codex',label:'Codex',accountKey:'acct',scope:scope('host_a') },{ id:'there',providerId:'codex',label:'Codex',accountKey:null,scope:scope('host_b') },{ id:'pool',providerId:'codex',label:'Pooled',accountKey:'pool',scope:{ kind:'shared' } }] }
      : input.resourceId==='there' ? { accountKey:null,observedAt:null,usage:{ status:'expired' } } : { accountKey:input.resourceId,observedAt:1,usage:{ status:'ok',planLabel:'Pro',windows:[] } };
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },
      system:{ config: async () => ({ primaryHostId:'host_a' }) },
      plugins:{ experimental_discoverRpc: async () => [{ pluginId:'provider-codex' }],callRpc: rpc } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    registerRpc(bb,db,bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' } }) as never);
    try {
      const r=await harness.behavior.callRpc('limits',{}) as { accounts:{ label:string;status:string }[] };
      expect(r.accounts.map(a => [a.label,a.status])).toEqual([['Codex','ok'],['Pooled','ok']]);
      expect(r.accounts[0]).not.toHaveProperty('host');
    } finally { await harness.lifecycle.dispose(); }
  });
  it('offers the priced models of bb providers as reference models, with the built-in list as fallback', async () => {
    const models: Record<string,string[]> = { 'claude-code':['claude-opus-5-5','claude-sonnet-5-5','mystery-model'], codex:['gpt-6.2-sol'], 'local-models':['qwen-local'] };
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },
      providers:{ list: async () => Object.keys(models).map(id => ({ id })),models: async ({ providerId }: { providerId:string }) => ({ models:models[providerId]!.map(model => ({ model,displayName:model.toUpperCase() })),modelLoadError:null }) } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' },referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' },includeOutsideBb:{ type:'boolean',default:false,label:'Outside' },priceOverrides:{ type:'string',default:'{}',label:'Overrides' } });
    registerRpc(bb,db,settings);
    try {
      const r=await harness.behavior.callRpc('config.options',{}) as { referenceModels:{ model:string;provider:string|null }[] };
      // Unpriced and local models are left out: they cannot price a saving.
      expect(r.referenceModels.map(m => [m.provider,m.model])).toEqual([['claude-code','claude-opus-5-5'],['claude-code','claude-sonnet-5-5'],['codex','gpt-6.2-sol']]);
      await harness.behavior.callRpc('config.set',{ key:'referenceModel',value:'gpt-6.2-sol' });
      expect((await settings.get()).referenceModel).toBe('gpt-6.2-sol');
      await expect(harness.behavior.callRpc('config.set',{ key:'referenceModel',value:'mystery-model' })).rejects.toThrow();
      // Providers gone: the last list they gave is offered, not the built-in one.
      for (const k of Object.keys(models)) models[k]=[];
      expect(((await harness.behavior.callRpc('config.options',{})) as { referenceModels:{ model:string }[] }).referenceModels.map(m => m.model)).toEqual(['claude-opus-5-5','claude-sonnet-5-5','gpt-6.2-sol']);
    } finally { await harness.lifecycle.dispose(); }
    const fallback=setup();
    try { expect(((await fallback.harness.behavior.callRpc('config.options',{})) as { referenceModels:{ model:string }[] }).referenceModels.map(m => m.model)).toContain('claude-sonnet-5-5'); }
    finally { await fallback.harness.lifecycle.dispose(); }
  });
  it('reads and sets one global setting at a time, validated by that setting', async () => {
    const { harness,settings }=setup();
    try {
      await harness.behavior.callRpc('config.set',{ key:'rawRetentionDays',value:45 });
      expect((await settings.get()).rawRetentionDays).toBe(45);
      expect((await harness.behavior.callRpc('config.get',{}) as { values:Record<string,unknown> }).values.rawRetentionDays).toBe(45);
      await expect(harness.behavior.callRpc('config.set',{ key:'rawRetentionDays',value:3 })).rejects.toThrow();
      await expect(harness.behavior.callRpc('config.set',{ key:'priceOverrides',value:'not json' })).rejects.toThrow();
      await expect(harness.behavior.callRpc('config.set',{ key:'nope',value:1 })).rejects.toThrow();
      expect((await settings.get()).rawRetentionDays).toBe(45);
    } finally { await harness.lifecycle.dispose(); }
  });
  it('answers limits at once from the last known accounts while providers are slow, and marks them stale', async () => {
    const never=new Promise<never>(() => {});
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },
      plugins:{ experimental_discoverRpc: async () => [{ pluginId:'provider-claude-code' }],callRpc: () => never } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    const account={ providerId:'claude-code',label:'Claude Code',plan:null,status:'ok',message:null,observedAt:1,windows:[] };
    // A window whose reset has passed belongs to a period that is over: dropped, not shown with old numbers.
    const over={ id:'w',label:'5h',kind:'session',usedPercent:80,resetsAt:1000,model:null };
    db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-last',?)").run(JSON.stringify({ at:1,accounts:[{ ...account,windows:[over] }] }));
    const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' },referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' },includeOutsideBb:{ type:'boolean',default:false,label:'Outside' },priceOverrides:{ type:'string',default:'{}',label:'Overrides' } });
    registerRpc(bb,db,settings);
    try { expect((await harness.behavior.callRpc('limits',{}) as { accounts:unknown[] }).accounts).toEqual([{ ...account,message:'reset, no fresh report yet',stale:true,sizeAlert:null }]); }
    finally { await harness.lifecycle.dispose(); }
  });
  it('preserves Other members through summary RPC and CLI while bounding text', async () => {
    const {harness,db}=setup();
    try {
      const hour=Math.floor(Date.now()/3600000)*3600000;
      const insert=db.prepare('INSERT INTO usage_hourly(hour,provider,model,thread_id,project_id,calls,fresh_in) VALUES (?,?,?,?,?,1,1000)');
      for (let i=0;i<60;i++) insert.run(hour,'local-models',`local-${String(i).padStart(2,'0')}`,'thread','project');
      for (let i=0;i<5;i++) insert.run(hour,'claude-code',`unpriced-${i}`,'thread','project');
      const rpc=await harness.behavior.callRpc('summary',{range:'week',by:'model'}) as { breakdown:{key:string;members?:{model:string;cost:{usd:number|null};calls:number}[]}[] };
      const local=rpc.breakdown.find(b=>b.key==='other:local-models')!;
      expect(local.members).toHaveLength(57);
      expect(rpc.breakdown.find(b=>b.key==='other:claude-code')?.members).toEqual(expect.arrayContaining([expect.objectContaining({model:'unpriced-3',cost:expect.objectContaining({usd:null}),calls:1})]));
      const text=await harness.behavior.runCli(['summary']);
      expect(text.stdout.split('\n').length).toBeLessThanOrEqual(60);
      expect(text.stdout).toContain('  local-03: $0.0000; 1 calls');
      expect(text.stdout).toContain('and 54 more models');
      expect(text.stdout).toMatch(/unpriced-[34]: \? \(partial\); 1 calls/);
      const json=JSON.parse((await harness.behavior.runCli(['summary','--json'])).stdout);
      expect(json.models.breakdown.find((b:{key:string})=>b.key==='other:local-models').members).toHaveLength(57);
      expect(json.models.breakdown.find((b:{key:string})=>b.key==='other:claude-code').members[0].cost.usd).toBeNull();
    } finally { await harness.lifecycle.dispose(); }
  });
  it('prioritizes all named and Other rows over members in bounded CLI text', async () => {
    const {harness,db}=setup();
    try {
      const hour=Math.floor(Date.now()/3600000)*3600000;
      const insert=db.prepare('INSERT INTO usage_hourly(hour,provider,model,thread_id,project_id,calls,fresh_in) VALUES (?,?,?,?,?,1,1000)');
      for (const provider of ['claude-code','codex','antigravity'])
        for (let i=0;i<14;i++) insert.run(hour,provider,`claude-sonnet-5-5-${20260101+i}`,'thread','project');
      for (let i=0;i<8;i++) insert.run(hour,'local-models',`local-${i}`,'thread','project');
      const result=await harness.behavior.callRpc('summary',{range:'week',by:'model'}) as {breakdown:{key:string}[]};
      expect(result.breakdown).toHaveLength(37);
      const text=(await harness.behavior.runCli(['summary'])).stdout;
      expect(text.split('\n').length).toBeLessThanOrEqual(60);
      for (const row of result.breakdown) expect(text.split('\n').some(line=>line.startsWith(`${row.key}:`))).toBe(true);
      expect(text).toContain('other:antigravity:');
      expect(text).toContain('other:local-models:');
      expect(text).toMatch(/and \d+ more models/);
    } finally { await harness.lifecycle.dispose(); }
  });
  it('serves the import progress alone, while status and the CLI keep the database size and sources', async () => {
    const { harness,db }=setup();
    try {
      db.prepare("INSERT INTO cursor VALUES ('backfill-progress',?)").run(JSON.stringify({ processedThreads:2,totalThreads:5,done:false,startedAt:1 }));
      await expect(harness.behavior.callRpc('backfill',{})).resolves.toEqual({ processedThreads:2,totalThreads:5,done:false,startedAt:1 });
      await expect(harness.behavior.callRpc('status',{})).resolves.toMatchObject({ backfill:{ processedThreads:2 },disk:{ rows:{ usage_raw:0 } },sources:expect.arrayContaining([expect.objectContaining({ id:'agy-log',state:'no-data' })]) });
      expect((await harness.behavior.runCli(['status'])).stdout).toContain('Disk:');
      const summary=JSON.parse((await harness.behavior.runCli(['summary','--json'])).stdout);
      expect(summary.providers).not.toHaveProperty('compactions');
    } finally { await harness.lifecycle.dispose(); }
  });
  it.each(['day','week','month','3m'] as const)('answers summary --brief for %s from one calculation with the fields of the full answer', async range => {
    vi.useFakeTimers({ toFake:['Date'] }); vi.setSystemTime(new Date(2026,11,16,12));
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] } } });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' },referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' },includeOutsideBb:{ type:'boolean',default:false,label:'Outside' },priceOverrides:{ type:'string',default:'{}',label:'Overrides' } });
    const handlers=registerRpc(bb,db,settings);
    const summary=vi.fn(handlers.summary);
    registerCli(bb,{ ...handlers,summary });
    const run=async (...args:string[]) => {
      summary.mockClear();
      const result=await harness.behavior.runCli(['summary','--range',range,...args]);
      expect(result.exitCode).toBe(0);
      return result.stdout;
    };
    const check=async () => {
      const full=JSON.parse(await run('--json')).providers;
      expect(summary).toHaveBeenCalledTimes(2);
      const short=await run('--brief');
      expect(summary).toHaveBeenCalledTimes(1);
      expect(await run('--brief','--json')).toBe(short);
      expect(JSON.parse(short)).toEqual({
        range,from:full.from,to:full.to,
        current:{ usd:full.totals.usd,estimated:full.totals.estimated,partial:full.totals.partial,calls:full.kpis.calls,tokens:full.kpis.tokens },
        previous:full.previous && { usd:full.previous.usd,estimated:full.previous.estimated,partial:full.previous.partial,calls:full.kpis.callsPrev,tokens:full.kpis.tokensPrev },
        localSavings:full.localSavings,compactionSavings:full.compactionSavings,backfill:'not_reported_by_summary',
      });
      return { short,view:JSON.parse(short) };
    };
    try {
      const hour=(hoursAgo:number) => Math.floor(Date.now()/3600000-hoursAgo)*3600000;
      const insert=db.prepare('INSERT INTO usage_hourly(hour,provider,model,thread_id,project_id,calls,fresh_in) VALUES (?,?,?,?,?,200,629900)');
      insert.run(hour(1),'claude-code','claude-sonnet-5-5','thread','project');
      // History starts inside the current range: there is no previous period to report.
      expect((await check()).view).toMatchObject({ previous:null,current:{ calls:200,tokens:629900 } });
      insert.run(hour(1),'claude-code','unpriced-model','thread','project');
      for (const days of [1,10,45,120,400]) insert.run(hour(days*24+1),'claude-code','claude-sonnet-5-5','thread','project');
      const { short,view }=await check();
      expect(view.previous.calls).toBeGreaterThan(0);
      expect(view.current.partial).toBe(true);
      if (range==='week') expect(Buffer.byteLength(short)).toBeLessThanOrEqual(1024);
    } finally { await harness.lifecycle.dispose(); vi.useRealTimers(); }
  });
  it('runs status and summary with JSON and bounded text output', async () => {
    const { harness }=setup();
    try {
      for (const cmd of ['status','summary']) {
        const text=await harness.behavior.runCli([cmd]); expect(text.exitCode).toBe(0); expect(text.stdout.split('\n').length).toBeLessThanOrEqual(60);
        const json=await harness.behavior.runCli([cmd,'--json']); expect(json.exitCode).toBe(0); expect(() => JSON.parse(json.stdout)).not.toThrow();
      }
      expect((await harness.behavior.runCli(['summary','--range','invalid'])).exitCode).not.toBe(0);
    } finally { await harness.lifecycle.dispose(); }
  });
});

it('lists all usage projects, resolves names, and coalesces the five-minute name cache',async()=>{
  vi.useFakeTimers();
  const {harness,db}=setup();
  const list=vi.fn(async()=>[{id:'p',name:'Project P'}]);
  harness.sdk.stub('projects.list',list);
  const now=Date.now(), hour=Math.floor(now/3600000)*3600000;
  const insert=db.prepare("INSERT INTO usage_hourly(hour,project_id,calls) VALUES (?,?,1)");
  for(const id of ['p','unknown','~outside','~local-calls']) insert.run(hour,id);
  insert.run(hour-201*86400000,'expired');
  try {
    const [a,b]=await Promise.all([harness.behavior.callRpc('projects',{}),harness.behavior.callRpc('projects',{})]);
    expect(a).toEqual(b);
    expect(a).toEqual({items:[{projectId:'expired',name:'expired'},{projectId:'p',name:'Project P'},{projectId:'unknown',name:'unknown'},
      {projectId:'~local-calls',name:'Local calls'},{projectId:'~outside',name:'Outside bb'}]});
    expect(list).toHaveBeenCalledTimes(1); expect(list).toHaveBeenCalledWith({includePersonal:true});
    vi.advanceTimersByTime(299999); await harness.behavior.callRpc('projects',{}); expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); await harness.behavior.callRpc('projects',{}); expect(list).toHaveBeenCalledTimes(2);
    db.exec("DELETE FROM usage_hourly WHERE project_id LIKE '~%'");
    expect((await harness.behavior.callRpc('projects',{}) as {items:{projectId:string}[]}).items.map(p=>p.projectId)).toEqual(['expired','p','unknown']);
    // Verify optional filters survive the validated RPC boundary.
    for(const method of ['summary','topThreads']) {
      const input=method==='summary' ? {range:'day',by:'provider',projectId:'none',compactions:true} : {range:'day',offset:0,limit:50,projectId:'none'};
      const value=await harness.behavior.callRpc(method,input);
      expect(value).toMatchObject(method==='summary' ? {kpis:{calls:0},compactions:[]} : {items:[]});
    }
  } finally {vi.useRealTimers(); await harness.lifecycle.dispose();}
});
it('exposes wakeCost unknown/not_found, CLI, and a 30 second watchlist memo',async()=>{
 vi.useFakeTimers();vi.setSystemTime(10000000);const {harness,db}=setup();
 try{
  db.prepare("INSERT INTO threads(id,provider_id,title) VALUES ('ctx','codex','Context')").run();
  const unknown=await harness.behavior.callRpc('wakeCost',{threadId:'ctx'});expect(unknown).toMatchObject({contextTokens:null,coldCostUsd:null});
  await expect(harness.behavior.callRpc('wakeCost',{threadId:'absent'})).rejects.toMatchObject({code:'not_found'});
  db.prepare("INSERT INTO usage_raw(key,thread_id,provider,model,ts,prompt_tokens,fresh_in) VALUES ('call','ctx','codex','gpt-6.1-sol',?,300000,300000)").run(Date.now());
  expect(await harness.behavior.callRpc('watchlist',{})).toMatchObject({items:[{threadId:'ctx',contextTokens:300000}]});
  const cli=await harness.behavior.runCli(['wake-cost','ctx','--json']);expect(cli.exitCode).toBe(0);expect(JSON.parse(cli.stdout)).toMatchObject({threadId:'ctx',contextTokens:300000});
  expect((await harness.behavior.runCli(['wake-cost','ctx'])).stdout).toContain('estimate');
  db.prepare('UPDATE usage_raw SET prompt_tokens=10').run();
  await vi.advanceTimersByTimeAsync(29999);expect((await harness.behavior.callRpc('watchlist',{}) as {items:unknown[]}).items).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);expect(await harness.behavior.callRpc('watchlist',{})).toEqual({items:[]});
 }finally{await harness.lifecycle.dispose();vi.useRealTimers();}
});

describe('public limits.get', () => {
  const NOW=1700002400000, L=604800000, RESET=1700600000000, START=RESET-L, H=3_600_000, M=60_000;
  const asPlugin={ experimental_caller:{ kind:'plugin' as const,pluginId:'example-plugin' } };
  type Win={ kind:string;id:string;label:string;usedPercent:number;resetsAt:string;model:string|null };
  const weekly=(usedPercent:number,resetsAt=RESET,label='Weekly limit'): Win => ({ kind:'weekly',id:label==='Weekly limit'?'secondary':label,label,usedPercent,resetsAt:new Date(resetsAt).toISOString(),model:null });
  const provider={ pluginId:'provider-claude-code',resourceId:'res-example' }, pool={ pluginId:'account-pool',resourceId:'pool-acct-example' };
  const direct = { providerId:'claude-code', modelId:'claude-sonnet-5-5', familyKey:'sonnet', route:'direct' as const };
  const pooled = { ...direct, route:'pooled' as const };
  const hostId = 'host_example';
  const poolRow = (id = pool.resourceId, fields: Record<string, unknown> = {}) => ({
    id, provider:'claude', kind:'oauth', enabled:true, status:'ready', heldUntil:null, usageRestriction:null, ...fields,
  });
  const routable = { accepting:true, routing:{ claude:true, codex:true }, parent:null };
  type Opts={ windows?:(call:number) => Win[]; claudeAccounts?:number; codex?:boolean; observedAt?:number; outside?:boolean;
    routing?:unknown; poolRows?:unknown; twoPoolAccounts?:boolean; alias?:boolean; foreignDirect?:boolean; secondObservedAt?:number;
    secondWindows?:Win[]; directProvider?:string; none?:boolean;
    poolWindows?:Win[] | ((reads:number) => Win[]); poolFailAfter?:number; poolListKey?:() => string | null; poolReadKey?:() => string; seedLast?:unknown; aliasWindows?:Win[]; poolFresh?:{ observedAt:number;windows:Win[] } };
  async function open(o:Opts={}) {
    vi.useFakeTimers({ toFake:['Date'] }); vi.setSystemTime(NOW);
    let calls=0, poolReads=0;
    const readKey = () => o.poolReadKey?.() ?? 'acct-example';
    const methods: string[] = [];
    const rpc=async ({ pluginId,method,input }: { pluginId:string;method:string;input:{ resourceId?:string } }) => {
      methods.push(method);
      if (method==='status.get') {
        if (o.routing instanceof Error) throw o.routing;
        return o.routing ?? routable;
      }
      if (method==='account.list') return o.poolRows ?? [];
      if (method.endsWith('listResources')) return pluginId==='provider-claude-code'
        ? { resources:Array.from({ length:o.claudeAccounts ?? 1 },(_,i) => ({ id:i ? `res-${i}` : 'res-example',providerId:o.directProvider ?? 'claude-code',label:'Claude Code',accountKey:i ? `acct-${i}` : 'acct-example',
          scope:o.foreignDirect ? {kind:'host',hostId:'host_other'} : {kind:'shared'} })) }
        : { resources:[{ id:'pool-acct-example',providerId:'claude-code',label:'Claude Code',accountKey:o.poolListKey ? o.poolListKey() : 'acct-example' },
          ...(o.twoPoolAccounts ? [{ id:'pool-secondary',providerId:'claude-code',label:'Second',accountKey:'pool-secondary' }] : []),
          ...(o.alias ? [{ id:'pool-alias',providerId:'claude-code',label:'Alias',accountKey:'acct-example' }] : []),
          ...(o.codex ? [{ id:'pool-acct-example-2',providerId:'codex',label:'Codex',accountKey:'acct-example',scope:{ kind:'host',hostId:'host_example',hostName:'Example Mac' } }] : [])] };
      if (input.resourceId==='pool-acct-example-2') return { accountKey:'acct-example',observedAt:null,usage:{ status:'unauthenticated',message:'sign in again' } };
      if (input.resourceId==='pool-secondary') return { accountKey:'pool-secondary',observedAt:o.secondObservedAt ?? NOW-3*M,
        usage:{ status:'ok',windows:o.secondWindows ?? [weekly(85,NOW+L/2)] } };
      if (input.resourceId==='res-example') calls++;
      if (pluginId==='account-pool' && (input as { refresh?:boolean }).refresh && input.resourceId==='pool-acct-example' && o.poolFresh)
        return { accountKey:readKey(),observedAt:o.poolFresh.observedAt,usage:{ status:'ok',windows:o.poolFresh.windows } };
      if (pluginId==='account-pool' && input.resourceId==='pool-acct-example' && (o.poolWindows || o.poolFailAfter !== undefined)) {
        poolReads++;
        if (o.poolFailAfter !== undefined && poolReads > o.poolFailAfter) throw new Error('pool report failed');
        if (o.poolWindows) return { accountKey:readKey(),observedAt:o.observedAt ?? NOW-M,usage:{ status:'ok',windows:typeof o.poolWindows === 'function' ? o.poolWindows(poolReads) : o.poolWindows } };
      }
      if (pluginId==='account-pool' && input.resourceId==='pool-alias' && o.aliasWindows) return { accountKey:'acct-example',observedAt:o.observedAt ?? NOW-M,usage:{ status:'ok',windows:o.aliasWindows } };
      const key=input.resourceId==='pool-acct-example' ? readKey() : input.resourceId==='res-example' || input.resourceId==='pool-alias' ? 'acct-example' : `acct-${input.resourceId!.slice(4)}`;
      return { accountKey:key,observedAt:o.observedAt ?? NOW-M,usage:{ status:'ok',planLabel:'Max 5x',windows:o.windows?.(calls) ?? [weekly(1)] } };
    };
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },system:{ config: async () => ({ primaryHostId:'host_example' }) },
      plugins:{ experimental_discoverRpc: async () => o.none ? [] : [{ pluginId:'account-pool' },{ pluginId:'provider-claude-code' }],callRpc: rpc } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    if (o.seedLast) db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-last',?)").run(JSON.stringify(o.seedLast));
    const settings=bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' },referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' },includeOutsideBb:{ type:'boolean',default:o.outside ?? false,label:'Outside' },priceOverrides:{ type:'string',default:'{}',label:'Overrides' } });
    registerCli(bb,registerRpc(bb,db,settings));
    const get=async (input:{ hostId?:string; roomFor?: (typeof direct | typeof pooled)[] }={}) => await harness.behavior.callRpc('limits.get',input,asPlugin) as z.infer<typeof limitsGetSchema>;
    const room=async (candidates:unknown[],host=hostId) => await harness.behavior.callRpc('limits.room.v2',{ hostId:host,candidates },asPlugin) as z.infer<typeof roomV2Schema>;
    const preferred=async (input:{ hostId?:string }={}) => await harness.behavior.callRpc('limits.preferred.v1',input,asPlugin) as z.infer<typeof preferredSchema>;
    return { db,harness,get,room,preferred,methods,settings,reads:() => poolReads,close: async () => { await harness.lifecycle.dispose(); vi.useRealTimers(); } };
  }
  const seedPrevious=(db:{ prepare(sql:string):{ run(...a:unknown[]):unknown } }) => db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-windows',?)")
    .run(JSON.stringify({ 'claude-code\u0000acct-example\u0000Weekly limit':{ last:{ startsAt:START-L,resetsAt:START,observedAt:START-H,usedPercent:40 } } }));

  it('gives other plugins every account with its windows; early in a week it projects the previous window\'s pace (shared fixture)', async () => {
    const t=await open({ codex:true });
    try {
      seedPrevious(t.db);
      // The previous pace (40% over that window) weighs as two days of observed time against 1% in the 2 h since the reset.
      const asOf=NOW-M, prevPace=40/((START-H)-(START-L)), PRIOR=2*24*H, forecastPercent=1+(1+prevPace*PRIOR)/(asOf-START+PRIOR)*(RESET-asOf);
      expect(await t.get()).toEqual({ version:1,now:NOW,accounts:[
        { accountId:'claude-code\u0000acct-example',providerId:'claude-code',label:'Claude Code',plan:'Max 5x',host:null,source:provider,sources:[provider,pool],
          status:'ok',message:null,observedAt:asOf,stale:false,
          windows:[{ key:'Weekly limit',id:'secondary',label:'Weekly limit',kind:'weekly',model:null,usedPercent:1,resetsAt:RESET,startsAt:START,lengthMs:L,
            elapsedShare:(asOf-START)/L,forecastPercent,pace:forecastPercent/100,runsOutAt:null,room:true,
            forecast:{ method:'previous-window',reason:null,usdPerHour:null,usdPerPercent:null },asOf,stale:false,seenAt:null }] },
        { accountId:'codex\u0000acct-example',providerId:'codex',label:'Codex',plan:null,host:{ id:'host_example',name:'Example Mac' },
          source:{ pluginId:'account-pool',resourceId:'pool-acct-example-2' },sources:[{ pluginId:'account-pool',resourceId:'pool-acct-example-2' }],
          status:'unauthenticated',message:'sign in again',observedAt:null,stale:false,windows:[] },
      ] });
      expect(forecastPercent).toBeCloseTo(42.5,1);
      // Another machine's account is left out unless that machine is asked for; shared ones always come.
      expect((await t.get({ hostId:'host_other' })).accounts.map(a => a.providerId)).toEqual(['claude-code']);
    } finally { await t.close(); }
  });

  it('adds room scores only on request, with no routing read for legacy or direct calls', async () => {
    const t=await open({ windows:() => [weekly(75,NOW+L/2)] });
    try {
      expect(await t.get()).not.toHaveProperty('roomScores');
      expect(t.methods.filter(m => m === 'account.list')).toHaveLength(1); // legacy plan labels
      expect(t.methods).not.toContain('status.get');
      const result = await t.get({ hostId, roomFor:[direct] });
      expect(result.roomScores).toEqual([{ hostId,...direct,state:'known',score:0.5,reasonCode:null,
        observedAt:NOW-M,validUntil:NOW+29*M,coverage:{ usable:1,measured:1,paidKeys:0 },
        windows:[{ accountId:expect.stringMatching(/^[a-f0-9]{64}$/),key:'Weekly limit',usedPercent:75,
          observedAt:NOW-M,resetsAt:NOW+L/2,lengthMs:L }] }]);
      expect(result.roomScores?.[0].windows[0]).not.toHaveProperty('email');
      expect(t.methods.filter(m => m === 'account.list')).toHaveLength(1);
      expect(t.methods).not.toContain('status.get');
      await expect(t.get({ roomFor:[direct] })).rejects.toThrow();
      await expect(t.get({ hostId,roomFor:[direct,direct] })).rejects.toThrow();
    } finally { await t.close(); }
  });

  it('measures all usable pooled subscription identities once and excludes paid keys from the mean', async () => {
    const t=await open({ windows:() => [weekly(70,NOW+L/2)], twoPoolAccounts:true, alias:true,
      poolRows:[poolRow(),poolRow('pool-alias'),poolRow('pool-secondary'),poolRow('paid',{kind:'api-key'}),
        poolRow('error',{status:'error'}),poolRow('disabled',{enabled:false}),poolRow('exhausted',{status:'exhausted'}),
        poolRow('held',{heldUntil:NOW+M}),poolRow('restricted',{usageRestriction:{reason:'spend_control_reached',resetAt:NOW+M}})] });
    try {
      const row = (await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0];
      expect(row).toMatchObject({ state:'known',observedAt:NOW-3*M,validUntil:NOW+27*M,
        coverage:{ usable:3,measured:2,paidKeys:1 } });
      expect(row?.score).toBeCloseTo(0.45);
      expect(row?.windows).toHaveLength(2);
      expect(t.methods.filter(m => m === 'status.get')).toHaveLength(1);
      expect(t.methods.filter(m => m === 'account.list')).toHaveLength(2);
    } finally { await t.close(); }
  });

  it.each([
    { poolRows:[poolRow('exhausted',{status:'exhausted'})], why:'no_usable_accounts' },
    { poolRows:[poolRow('paid',{kind:'api-key'}),poolRow('exhausted',{status:'exhausted'})], why:'paid_keys_only' },
    { poolRows:[poolRow('unmatched')], why:'account_unverified' },
    { poolRows:[poolRow(),poolRow('pool-secondary')], twoPoolAccounts:true, secondObservedAt:NOW-31*M, why:'incomplete_windows' },
    { poolRows:[poolRow('bad',{kind:null})], why:'routing_unverified' },
    { routing:{...routable,routing:{claude:false,codex:true}}, why:'routing_unverified' },
    { routing:{...routable,parent:{mode:'proxy',availability:{claude:false,codex:true}}}, why:'routing_unverified' },
    { routing:new Error('timeout'), why:'routing_unverified' },
  ])('returns $why when pooled evidence cannot score', async ({why,...options}) => {
    const t=await open(options);
    try {
      expect((await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0]).toMatchObject({
        state:'unknown',score:null,reasonCode:why,observedAt:null,validUntil:null,windows:[],
      });
    } finally { await t.close(); }
  });

  it('uses the observation scope of the direct source and never scores a remote pool', async () => {
    const t=await open({ foreignDirect:true,poolRows:[poolRow()] });
    try {
      expect((await t.get({ hostId,roomFor:[direct] })).roomScores?.[0]).toMatchObject({reasonCode:'account_unverified'});
      expect((await t.get({ hostId:'host_other',roomFor:[pooled] })).roomScores?.[0]).toMatchObject({reasonCode:'routing_unverified'});
      expect(t.methods).not.toContain('status.get');
    } finally { await t.close(); }
  });

  it('applies exact and family windows, excludes a different family, and expires at a nonlimiting reset', async () => {
    const general = weekly(75,NOW+L/2);
    const exact = { ...weekly(100,NOW+L/2,'Exact'),model:direct.modelId };
    const fable = { ...weekly(100,NOW+L/2,'Fable'),model:'fable' };
    const family = { ...weekly(95,NOW+L/2,'Family'),model:'SONNET' };
    const short = { ...weekly(0,NOW+5*M,'5h'),kind:'five-hour' };
    const t=await open({ windows:() => [general,exact,fable,family,short],poolRows:[poolRow()] });
    try {
      const row=(await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0];
      expect(row).toMatchObject({ state:'known',score:0,validUntil:NOW+5*M,
        windows:[{key:'weekly:claude-sonnet-5-5'}] });
      const second=(await t.get({ hostId,roomFor:[{...pooled,modelId:'claude-sonnet-next'}] })).roomScores?.[0];
      expect(second).toMatchObject({state:'known',windows:[{key:'weekly:sonnet'}]});
      expect(second?.score).toBeCloseTo(0.1);
      vi.setSystemTime(NOW+6*M);
      expect((await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0]).toMatchObject({reasonCode:'incomplete_windows'});
    } finally { await t.close(); }
  });

  describe('limits.preferred.v1', () => {
    it('ranks the providers this machine sees with no input, by their provider-wide windows', async () => {
      const opusFull = { ...weekly(100,NOW+L/2,'Opus'),model:'opus' };
      const t=await open({ windows:() => [weekly(40,NOW+L/2),opusFull],poolRows:[poolRow()] });
      try {
        const r = await t.preferred();
        expect(r).toMatchObject({ version:1,hostId,now:NOW });
        expect(r.providers).toEqual([{ providerId:'claude-code',route:'pooled',state:'ready',score:expect.closeTo(1.2),observedAt:NOW-M,validUntil:NOW+29*M }]);
        expect(r.preferred).toEqual(r.providers[0]);
        const cli=await t.harness.behavior.runCli(['preferred']);
        expect(cli.exitCode).toBe(0);
        expect(cli.stdout).toMatch(/^Preferred: claude-code \(pooled, score 1\.20\)\n {2}claude-code \[pooled\]: ready, score 1\.20/);
        expect(JSON.parse((await t.harness.behavior.runCli(['preferred','--json'])).stdout)).toEqual(r);
        // Another machine: the local pool does not describe its route.
        expect(await t.preferred({ hostId:'host_other' })).toMatchObject({ hostId:'host_other',preferred:null,providers:[{ providerId:'claude-code',route:'unknown',state:'unknown',reasonCode:'route_unverified' }] });
      } finally { await t.close(); }
    });

    it('prefers none when the pool cannot confirm the route, and refuses unknown input', async () => {
      const t=await open({ windows:() => [weekly(40,NOW+L/2)],routing:{ ...routable,accepting:false } });
      try {
        expect(await t.preferred()).toMatchObject({ preferred:null,providers:[{ providerId:'claude-code',state:'unknown',reasonCode:'route_unverified' }] });
        await expect(t.harness.behavior.callRpc('limits.preferred.v1',{ candidates:[] } as never,asPlugin)).rejects.toThrow();
      } finally { await t.close(); }
    });
  });

  describe('limits.room.v2', () => {
    const claude = { providerId:'claude-code',modelId:'claude-sonnet-5-5',familyKey:'sonnet' };
    const agy = { providerId:'antigravity',modelId:'gemini-4-hydrogen',familyKey:'hydrogen' };
    const full = (id:string) => weekly(100,NOW+L/2,id);
    const ready = { status:'ready' as const };
    const resultOf = async (o:Opts,candidate:object=claude) => { const t=await open(o); try { return (await t.room([candidate])).results[0]!; } finally { await t.close(); } };

    it('keeps a spend-controlled subscription with room when the other one is at 100%, and takes the best, not the mean', async () => {
      // Pro is used up and not ready; Business is ready under spend_control_reached because its window still has room.
      const result = await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[weekly(40,NOW+L/2)],twoPoolAccounts:true,
        poolRows:[poolRow(pool.resourceId,{status:'exhausted',usageRestriction:{reason:'usage_limit',resetAt:NOW+L/2}}),
          poolRow('pool-secondary',{usageRestriction:{reason:'spend_control_reached',resetAt:NOW+2*H}})] });
      expect(result).toEqual({ ...claude,route:'pooled',state:'ready',score:expect.closeTo(1.2),observedAt:NOW-3*M,validUntil:NOW+27*M });
      // The same pool with both rows ready: the weaker subscription does not drag the answer down, and order does not matter.
      for (const rows of [[poolRow(),poolRow('pool-secondary')],[poolRow('pool-secondary'),poolRow()]]) {
        const both = await resultOf({ windows:() => [weekly(95,NOW+L/2)],secondWindows:[weekly(40,NOW+L/2)],twoPoolAccounts:true,poolRows:rows });
        expect(both).toMatchObject({ state:'ready',route:'pooled' });
        expect((both as { score:number }).score).toBeCloseTo(1.2);
      }
    });

    it('is exhausted only when every usable subscription is confirmed used up, with when it can clear', async () => {
      const rows = [poolRow(),poolRow('pool-secondary')];
      expect(await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],twoPoolAccounts:true,poolRows:rows }))
        .toEqual({ ...claude,route:'pooled',state:'exhausted',observedAt:NOW-3*M,validUntil:NOW+27*M,retryAt:NOW+L/2 });
      // An unmatched usable row, a stale second reading, a paid key or a row whose restriction may just have ended: no verdict.
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(),poolRow('unmatched')] })).toMatchObject({ state:'unknown',reasonCode:'account_unverified' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],secondObservedAt:NOW-31*M,twoPoolAccounts:true,poolRows:rows }))
        .toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(),poolRow('paid',{kind:'api-key'})] })).toMatchObject({ state:'unknown',reasonCode:'paid_keys_only' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],twoPoolAccounts:true,
        poolRows:[poolRow(),poolRow('pool-secondary',{status:'exhausted',usageRestriction:{reason:'spend_control_reached',resetAt:NOW-M}})] }))
        .toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
    });

    const limited = (resetAt:number|null = NOW+2*H,reason = 'usage_limit') => ({ status:'exhausted' as const,usageRestriction:resetAt === null ? null : { reason,resetAt } });
    const two = { twoPoolAccounts:true as const };

    it('counts a computed-exhausted account in the proof, but never as room', async () => {
      // Both subscriptions are exhausted as Account Pooler computes them, and their windows say so.
      const both = { windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],...two,
        poolRows:[poolRow(pool.resourceId,limited()),poolRow('pool-secondary',limited())] };
      expect(await resultOf(both)).toEqual({ ...claude,route:'pooled',state:'exhausted',observedAt:NOW-3*M,validUntil:NOW+27*M,retryAt:NOW+L/2 });
      // One ready subscription out of room and one computed-exhausted: still exhausted, bounded by the restriction end.
      expect(await resultOf({ ...both,poolRows:[poolRow(),poolRow('pool-secondary',limited(NOW+10*M))] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+10*M,retryAt:NOW+L/2 });
      // A computed-exhausted account whose windows show room is no proof of exhaustion, and no room either.
      expect(await resultOf({ ...both,secondWindows:[weekly(40,NOW+L/2)] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[weekly(40,NOW+L/2)],...two,
        poolRows:[poolRow(),poolRow('pool-secondary',limited())] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      // Room on a ready subscription still wins over a computed-exhausted one.
      expect(await resultOf({ windows:() => [weekly(40,NOW+L/2)],secondWindows:[full('Weekly limit')],...two,
        poolRows:[poolRow(),poolRow('pool-secondary',limited())] })).toMatchObject({ state:'ready' });
      // An unmatched computed-exhausted account and no reading at all are not proof either.
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(),poolRow('ghost',limited())] })).toMatchObject({ state:'unknown',reasonCode:'account_unverified' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(pool.resourceId,limited())],observedAt:NOW-31*M })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
    });

    it('treats a computed-exhausted account on both sides of its reset', async () => {
      const short = { ...weekly(100,NOW+5*M,'5h'),kind:'five-hour' };
      const t=await open({ windows:() => [short],poolRows:[poolRow(pool.resourceId,limited(NOW+5*M))] });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+5*M });
        vi.setSystemTime(NOW+6*M);
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      } finally { await t.close(); }
      // The restriction ended while the pool still reports the account exhausted and its model window has not: no verdict.
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(pool.resourceId,limited(NOW-M))] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
    });

    it('bounds an exhaustion by the accounts that can become eligible, and leaves retryAt unknown when it cannot verify', async () => {
      const base = { windows:() => [full('Weekly limit')],...two };
      // A held sibling with room becomes eligible first.
      expect(await resultOf({ ...base,secondWindows:[weekly(40,NOW+L/2)],poolRows:[poolRow(),poolRow('pool-secondary',{heldUntil:NOW+5*M})] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+5*M });
      // A held sibling that is also out of room clears no earlier than its own window.
      expect(await resultOf({ ...base,secondWindows:[full('Weekly limit')],poolRows:[poolRow(),poolRow('pool-secondary',{heldUntil:NOW+5*M})] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+L/2 });
      // Its reading is too old to say what it brings: the exhaustion still holds until it is released, retryAt unknown.
      expect(await resultOf({ ...base,secondObservedAt:NOW-31*M,poolRows:[poolRow(),poolRow('pool-secondary',{heldUntil:NOW+5*M})] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:null });
      // A sibling that is out with no known end, and one that cannot be matched.
      expect(await resultOf({ ...base,poolRows:[poolRow(),poolRow('sick',{status:'error'})] })).toMatchObject({ state:'exhausted',validUntil:NOW+29*M,retryAt:null });
      expect(await resultOf({ ...base,poolRows:[poolRow(),poolRow('ghost',{heldUntil:NOW+5*M})] })).toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:null });
      // A held paid key serves again when it is released.
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:[poolRow(),poolRow('paid',{kind:'api-key',heldUntil:NOW+4*M})] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+4*M,retryAt:NOW+4*M });
    });

    it('does not mistake a short restriction for the end of a long model window', async () => {
      const result = await resultOf({ windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],...two,
        poolRows:[poolRow(),poolRow('pool-secondary',limited(NOW+2*M,'spend_control_reached'))] });
      // The restriction ends first and bounds how long the answer holds, but the account has no room until its window resets.
      expect(result).toMatchObject({ state:'exhausted',validUntil:NOW+2*M,retryAt:NOW+L/2 });
    });

    it('measures a model by the family it names, and refuses a contradicting familyKey', async () => {
      const opusFull = { ...weekly(100,NOW+L/2,'Opus'),model:'opus' }, sonnetFull = { ...weekly(100,NOW+L/2,'Sonnet'),model:'sonnet' };
      const sonnet = { providerId:'claude-code',modelId:'claude-sonnet-5-5' };
      // Another family's window does not limit it, with the family left out or given right.
      for (const candidate of [sonnet,{ ...sonnet,familyKey:'sonnet' },{ ...sonnet,familyKey:'SONNET' }])
        expect(await resultOf({ windows:() => [weekly(40,NOW+L/2),opusFull],poolRows:[poolRow()] },candidate)).toMatchObject({ state:'ready' });
      expect(await resultOf({ windows:() => [weekly(40,NOW+L/2),sonnetFull],poolRows:[poolRow()] },sonnet)).toMatchObject({ state:'exhausted' });
      // The actual RPC refuses Sonnet with an explicit Opus family, for the whole call.
      const t=await open({ windows:() => [weekly(40,NOW+L/2),opusFull],poolRows:[poolRow()] });
      try {
        const call=(candidates:unknown[]) => t.harness.behavior.callRpc('limits.room.v2',{ hostId,candidates } as never,asPlugin);
        await expect(call([{ ...sonnet,familyKey:'opus' }])).rejects.toThrow();
        await expect(call([sonnet,{ ...sonnet,modelId:'claude-sonnet-next',familyKey:'opus' }])).rejects.toThrow();
        await expect(call([{ providerId:'codex',modelId:'gpt-6.2-sol',familyKey:'terra' }])).rejects.toThrow();
        // A model that names no family keeps the caller's.
        await expect(call([{ providerId:'claude-code',modelId:'claude-custom',familyKey:'opus' }])).resolves.toBeDefined();
      } finally { await t.close(); }
    });

    it('lets a ready resource with room of its own stand against an exhausted alias of the same account, and not the other way round', async () => {
      const alias = { alias:true,windows:() => [weekly(40,NOW+L/2)] };
      expect(await resultOf({ ...alias,aliasWindows:[full('Weekly limit')],poolRows:[poolRow(),poolRow('pool-alias',limited())] })).toMatchObject({ state:'ready',route:'pooled' });
      expect(await resultOf({ ...alias,aliasWindows:[full('Weekly limit')],poolRows:[poolRow(pool.resourceId,limited()),poolRow('pool-alias')] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      // Exhausted evidence never makes room, even where it shows some.
      expect(await resultOf({ ...alias,poolRows:[poolRow(),poolRow('pool-alias',limited())] })).toMatchObject({ state:'ready' });
      expect(await resultOf({ windows:() => [full('Weekly limit')],alias:true,aliasWindows:[weekly(40,NOW+L/2)],poolRows:[poolRow(),poolRow('pool-alias',limited())] }))
        .toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      // A window that resets before the pool's restriction ends does not bring the account back sooner.
      const short = { ...weekly(100,NOW+5*M,'5h'),kind:'five-hour' };
      expect(await resultOf({ windows:() => [short],poolRows:[poolRow(pool.resourceId,limited(NOW+2*H))] })).toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+2*H });
    });

    it('measures the exact Pooler resource, not the report selected for the account', async () => {
      // The provider's own report (selected, shared) says 40% with no model window; the pool's report of the same identity has Sonnet at 100%.
      const sonnetFull = { ...weekly(100,NOW+L/2,'Sonnet'),model:'sonnet' };
      const options = { windows:() => [weekly(40,NOW+L/2)],poolWindows:[weekly(40,NOW+L/2),sonnetFull],poolRows:[poolRow()] };
      expect(await resultOf(options)).toMatchObject({ state:'exhausted',route:'pooled',retryAt:NOW+L/2 });
      // The other family on the same identity has room in the pool's own report.
      expect(await resultOf(options,{ providerId:'claude-code',modelId:'claude-opus-5-5' })).toMatchObject({ state:'ready' });
      // v1 keeps preferring the selected report and answers as before.
      const t=await open(options);
      try { expect((await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0]).toMatchObject({ state:'known',score:expect.closeTo(1.2) }); }
      finally { await t.close(); }
    });

    it('asks the exact pool resource for a newer reading when its own window has just reset', async () => {
      const over = { ...weekly(100,NOW+5*M,'5h'),kind:'five-hour' };
      const t=await open({ windows:() => [weekly(40,NOW+L/2)],poolWindows:[over],poolRows:[poolRow()],poolFresh:{ observedAt:NOW+5.5*M,windows:[{ ...weekly(20,NOW+5.5*M+5*H,'5h'),kind:'five-hour' }] } });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        vi.setSystemTime(NOW+6*M);
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'ready',observedAt:NOW+5.5*M });
      } finally { await t.close(); }
    });

    it('does not read a window the exact resource used to report and now leaves out as room, before or after its reset', async () => {
      const sonnetFull = (resetsAt:number) => ({ ...weekly(100,resetsAt,'Sonnet'),model:'sonnet' });
      // Before the reset: a later bulk collection of the pool resource omits the Sonnet window the direct report never had.
      const bulk=await open({ windows:() => [weekly(40,NOW+L/2)],poolWindows:reads => reads === 1 ? [weekly(40,NOW+L/2),sonnetFull(NOW+L/2)] : [weekly(40,NOW+L/2)],poolRows:[poolRow()] });
      try {
        expect((await bulk.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        vi.setSystemTime(NOW+2*M);
        await bulk.room([claude]); // starts the next collection
        await vi.waitFor(async () => expect((await bulk.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' }));
      } finally { await bulk.close(); }
      // After the reset: a targeted newer reading without that window is no evidence of room either.
      const targeted=await open({ windows:() => [weekly(40,NOW+L/2)],poolWindows:[weekly(40,NOW+L/2),sonnetFull(NOW+5*M)],poolRows:[poolRow()],
        poolFresh:{ observedAt:NOW+5.5*M,windows:[weekly(40,NOW+L/2)] } });
      try {
        expect((await targeted.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        vi.setSystemTime(NOW+6*M);
        expect((await targeted.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      } finally { await targeted.close(); }
      // An actual new Sonnet window after the reset is evidence again.
      const renewed=await open({ windows:() => [weekly(40,NOW+L/2)],poolWindows:[weekly(40,NOW+L/2),sonnetFull(NOW+5*M)],poolRows:[poolRow()],
        poolFresh:{ observedAt:NOW+5.5*M,windows:[weekly(40,NOW+L/2),{ ...weekly(10,NOW+5.5*M+L,'Sonnet'),model:'sonnet' }] } });
      try {
        await renewed.room([claude]);
        vi.setSystemTime(NOW+6*M);
        expect((await renewed.room([claude])).results[0]).toMatchObject({ state:'ready',observedAt:NOW+5.5*M });
      } finally { await renewed.close(); }
    });

    it('does not let an older good reading of a resource stand over its current failure', async () => {
      const t=await open({ windows:() => [weekly(40,NOW+L/2)],poolWindows:[weekly(40,NOW+L/2)],poolFailAfter:1,poolRows:[poolRow()] });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'ready' });
        vi.setSystemTime(NOW+2*M);
        await t.room([claude]); // starts the next collection, in which the pool resource fails while the provider is healthy
        await vi.waitFor(async () => expect((await t.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' }));
        vi.setSystemTime(NOW+4*M);
        await t.room([claude]);
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'unknown' });
        // The healthy provider keeps v1 on its own report.
        expect((await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0]).toMatchObject({ state:'known' });
      } finally { await t.close(); }
    });

    it.each([
      { name:'an unknown status beside an exhausted row',rows:[poolRow(pool.resourceId,limited()),poolRow('odd',{status:'throttled'})] },
      { name:'a row without its hold field',rows:[poolRow(),{ id:'bare',provider:'claude',kind:'oauth',enabled:true,status:'ready',usageRestriction:null }] },
      { name:'a row without its restriction field',rows:[poolRow(),{ id:'bare',provider:'claude',kind:'oauth',enabled:true,status:'ready',heldUntil:null }] },
    ])('leaves the route unverified for $name', async ({ rows }) => {
      expect(await resultOf({ windows:() => [full('Weekly limit')],poolRows:rows })).toEqual({ ...claude,route:'unknown',state:'unknown',reasonCode:'route_unverified' });
    });

    it('reads a held account as Account Pooler reports it, beside the others', async () => {
      const held = (heldUntil:number|null) => poolRow('pool-secondary',{ status:'held',heldUntil });
      const base = { windows:() => [weekly(40,NOW+L/2)],secondWindows:[weekly(40,NOW+L/2)],...two };
      // A normal hold does not hide the ready sibling.
      expect(await resultOf({ ...base,poolRows:[poolRow(),held(NOW+5*M)] })).toMatchObject({ state:'ready',route:'pooled' });
      expect(await resultOf({ ...base,poolRows:[held(NOW+5*M),poolRow()] })).toMatchObject({ state:'ready',route:'pooled' });
      // With the ready sibling out of room, the exhaustion holds only until the hold ends.
      expect(await resultOf({ ...base,windows:() => [full('Weekly limit')],poolRows:[poolRow(),held(NOW+5*M)] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+5*M });
      // Held alone gives no room and no verdict.
      expect(await resultOf({ ...base,poolRows:[poolRow(pool.resourceId,{ status:'held',heldUntil:NOW+5*M })] })).toMatchObject({ state:'unknown',reasonCode:'no_usable_accounts' });
      // A held status with no hold to wait for (missing or expired) is no room and cannot certify exhaustion.
      for (const until of [null,NOW-M]) {
        expect(await resultOf({ ...base,poolRows:[poolRow(),held(until)] })).toMatchObject({ state:'ready' });
        expect(await resultOf({ ...base,windows:() => [full('Weekly limit')],poolRows:[poolRow(),held(until)] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
        expect(await resultOf({ ...base,poolRows:[poolRow(pool.resourceId,{ status:'held',heldUntil:until })] })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      }
    });

    it('scores a pooled resource only for the identity its inventory names now, with no history of a former account', async () => {
      const sonnetFull = { ...weekly(100,NOW+L/2,'Sonnet'),model:'sonnet' };
      let listed = 'acct-example', read = 'acct-example';
      const t=await open({ windows:() => [weekly(40,NOW+L/2)],poolListKey:() => listed,poolReadKey:() => read,poolRows:[poolRow()],
        poolWindows:() => read === 'acct-example' ? [weekly(40,NOW+L/2),sonnetFull] : [weekly(40,NOW+L/2)] });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        // The resource id is reused by another account while a collection still reads the former one: nothing is scored.
        listed = 'acct-reauth';
        vi.setSystemTime(NOW+2*M);
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'account_unverified',route:'pooled' });
        // Once the collection reads the new account, its own fresh reading counts and the former account's Sonnet history does not.
        read = 'acct-reauth';
        // Each pass lets a minute go by, so a collection that is due starts, until the new account's reading is in.
        await vi.waitFor(async () => { vi.setSystemTime(Date.now()+61_000); expect((await t.room([claude])).results[0]).toMatchObject({ state:'ready',route:'pooled' }); });
      } finally { await t.close(); }
      // A current identity that cannot be read verifies nothing.
      expect(await resultOf({ windows:() => [weekly(40,NOW+L/2)],poolListKey:() => null,poolRows:[poolRow()] })).toMatchObject({ state:'unknown',reasonCode:'account_unverified' });
    });

    it('asks for a newer reading by the boundary of a window a bulk collection left out after its reset, and never scores before it', async () => {
      const sonnet = (resetsAt:number,used:number) => ({ ...weekly(used,resetsAt,'Sonnet'),model:'sonnet' });
      const options = { windows:() => [weekly(40,NOW+L/2)],poolRows:[poolRow()],
        poolWindows:(reads:number) => reads === 1 ? [weekly(40,NOW+L/2),sonnet(NOW+5*M,100)] : [weekly(40,NOW+L/2)] };
      const t=await open({ ...options,poolFresh:{ observedAt:NOW+5.5*M,windows:[weekly(40,NOW+L/2),sonnet(NOW+5.5*M+L,10)] } });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        vi.setSystemTime(NOW+6*M);
        await t.get(); // the next collection, run after the reset, leaves the window out
        await vi.waitFor(() => expect(t.reads()).toBeGreaterThan(1));
        // The restored reading arrives through the targeted read the omitted window's old boundary asks for.
        await vi.waitFor(async () => expect((await t.room([claude])).results[0]).toMatchObject({ state:'ready',observedAt:NOW+5.5*M }));
      } finally { await t.close(); }
      // Without a restored reading it stays unknown.
      const none=await open(options);
      try {
        expect((await none.room([claude])).results[0]).toMatchObject({ state:'exhausted' });
        vi.setSystemTime(NOW+6*M);
        await none.get();
        await vi.waitFor(() => expect(none.reads()).toBeGreaterThan(1));
        expect((await none.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      } finally { await none.close(); }
    });

    it('measures the exact direct resource with the history it kept before a restart', async () => {
      const hydrogen = { ...weekly(100,NOW+L/2,'Hydrogen'),model:'hydrogen' };
      const key = 'provider-claude-code\u0000res-example\u0000antigravity\u0000acct-example';
      const seen = [[key,[['weekly:hydrogen',{ at:NOW-2*M,w:{ ...hydrogen,id:'h',label:'Weekly · Hydrogen' } }]]]];
      // The report now omits the family window the resource reported before the restart.
      const agyHydrogen = { providerId:'antigravity',modelId:'gemini-4-hydrogen',familyKey:'hydrogen' };
      const settled = async (o:Opts) => {
        const t=await open({ directProvider:'antigravity',windows:() => [weekly(40,NOW+L/2)],...o });
        try {
          let result = (await t.room([agyHydrogen])).results[0]!;
          await vi.waitFor(async () => { result = (await t.room([agyHydrogen])).results[0]!; expect(result).not.toMatchObject({ reasonCode:'source_unavailable' }); });
          return result;
        } finally { await t.close(); }
      };
      expect(await settled({ seedLast:{ at:1,accounts:[],good:[],keys:[],seen } })).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows',route:'direct' });
      expect(await settled({})).toMatchObject({ state:'ready',route:'direct' });
    });

    it('claims a pooled route only for an explicit isolated pool and readable rows, even with nothing collected', async () => {
      const noParent = { accepting:true,routing:{ claude:true,codex:true } };
      expect(await resultOf({ windows:() => [weekly(10,NOW+L/2)],poolRows:[poolRow()],routing:noParent })).toEqual({ ...claude,route:'unknown',state:'unknown',reasonCode:'route_unverified' });
      expect(await resultOf({ windows:() => [weekly(10,NOW+L/2)],poolRows:[poolRow()],routing:{ ...routable,parent:{ mode:'isolate' } } })).toMatchObject({ state:'ready',route:'pooled' });
      // Nothing collected yet: readable rows give a pooled route with no source; unreadable ones none.
      expect(await resultOf({ none:true,poolRows:[poolRow()] })).toEqual({ ...claude,route:'pooled',state:'unknown',reasonCode:'source_unavailable' });
      expect(await resultOf({ none:true,poolRows:[poolRow('bad',{ kind:null })] })).toEqual({ ...claude,route:'unknown',state:'unknown',reasonCode:'route_unverified' });
      expect(await resultOf({ none:true,poolRows:[poolRow(),poolRow('odd',{ status:'throttled' })] })).toEqual({ ...claude,route:'unknown',state:'unknown',reasonCode:'route_unverified' });
    });

    it('does not turn a restriction with no known end into a finite retryAt', async () => {
      const both = { windows:() => [full('Weekly limit')],secondWindows:[full('Weekly limit')],...two };
      const open_ = { reason:'usage_limit',resetAt:null };
      expect(await resultOf({ ...both,poolRows:[poolRow(),poolRow('pool-secondary',{ status:'exhausted',usageRestriction:open_ })] })).toMatchObject({ state:'exhausted',retryAt:null,validUntil:NOW+27*M });
      expect(await resultOf({ ...both,poolRows:[poolRow(),poolRow('pool-secondary',limited(null))] })).toMatchObject({ state:'exhausted',retryAt:NOW+L/2 });
      expect(await resultOf({ ...both,secondWindows:[weekly(40,NOW+L/2)],poolRows:[poolRow(),poolRow('pool-secondary',{ heldUntil:NOW+5*M,usageRestriction:open_ })] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:null });
      expect(await resultOf({ ...both,secondWindows:[weekly(40,NOW+L/2)],poolRows:[poolRow(),poolRow('pool-secondary',{ heldUntil:NOW+5*M })] }))
        .toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+5*M });
    });

    it('rejects a ready or exhausted result for an unconfirmed route in the output schema', () => {
      const id = { providerId:'claude-code',modelId:'claude-sonnet-5-5' };
      const ready = { ...id,state:'ready',score:1,observedAt:NOW,validUntil:NOW+M }, spent = { ...id,state:'exhausted',observedAt:NOW,validUntil:NOW+M,retryAt:null };
      for (const route of ['direct','pooled'] as const) {
        expect(roomV2ResultSchema.safeParse({ ...ready,route }).success).toBe(true);
        expect(roomV2ResultSchema.safeParse({ ...spent,route }).success).toBe(true);
      }
      expect(roomV2ResultSchema.safeParse({ ...ready,route:'unknown' }).success).toBe(false);
      expect(roomV2ResultSchema.safeParse({ ...spent,route:'unknown' }).success).toBe(false);
      expect(roomV2ResultSchema.safeParse({ ...id,route:'unknown',state:'unknown',reasonCode:'route_unverified' }).success).toBe(true);
      expect(roomV2ResultSchema.safeParse({ ...ready,route:'pooled',score:0 }).success).toBe(false);
      expect(roomV2Schema.safeParse({ version:2,hostId,results:[{ ...ready,route:'pooled' }],extra:1 }).success).toBe(false);
    });

    it('does not carry a passed reset forward, and takes the new observation after it', async () => {
      const over = { ...weekly(100,NOW+5*M,'5h'),kind:'five-hour' };
      const t=await open({ windows:() => [over],poolRows:[poolRow()] });
      try {
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'exhausted',validUntil:NOW+5*M,retryAt:NOW+5*M });
        // Past the reset with no newer reading, the old 100% is neither still true nor free quota.
        vi.setSystemTime(NOW+6*M);
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      } finally { await t.close(); }
      // A subscription whose reading is fresh keeps the pool ready while the other waits for its new reading.
      const mixed=await open({ windows:() => [over],secondWindows:[weekly(40,NOW+L/2)],twoPoolAccounts:true,poolRows:[poolRow(),poolRow('pool-secondary')] });
      try {
        vi.setSystemTime(NOW+6*M);
        expect((await mixed.room([claude])).results[0]).toMatchObject({ state:'ready',route:'pooled' });
      } finally { await mixed.close(); }
      // The observation made after the reset is used as it stands.
      const after=await open({ observedAt:NOW+8*M,windows:() => [weekly(0,NOW+L)],poolRows:[poolRow()] });
      try {
        vi.setSystemTime(NOW+10*M);
        expect((await after.room([claude])).results[0]).toMatchObject({ state:'ready',observedAt:NOW+8*M });
      } finally { await after.close(); }
    });

    it('trusts neither coverage gaps nor a partial pool for a verdict, but a positive subscription is enough for ready', async () => {
      expect(await resultOf({ windows:() => [weekly(60,NOW+L/2)],poolRows:[poolRow(),poolRow('unmatched')] })).toMatchObject({ state:'ready',route:'pooled' });
      expect(await resultOf({ windows:() => [weekly(60,NOW+L/2)],secondObservedAt:NOW-31*M,twoPoolAccounts:true,poolRows:[poolRow(),poolRow('pool-secondary')] })).toMatchObject({ state:'ready' });
      expect(await resultOf({ windows:() => [weekly(60,NOW+L/2)],poolRows:[poolRow('paid',{kind:'api-key'})] })).toMatchObject({ state:'unknown',reasonCode:'paid_keys_only',route:'pooled' });
      expect(await resultOf({ poolRows:[poolRow('off',{enabled:false}),poolRow('held',{heldUntil:NOW+M}),poolRow('err',{status:'error'})] })).toMatchObject({ state:'unknown',reasonCode:'no_usable_accounts' });
    });

    it('scores a direct provider by its one exact observation and leaves Claude and Codex to the pool', async () => {
      expect(await resultOf({ directProvider:'antigravity',windows:() => [weekly(75,NOW+L/2)] },agy)).toEqual({ ...agy,route:'direct',state:'ready',score:0.5,observedAt:NOW-M,validUntil:NOW+29*M });
      expect(await resultOf({ directProvider:'antigravity',windows:() => [full('Weekly limit')] },agy)).toEqual({ ...agy,route:'direct',state:'exhausted',observedAt:NOW-M,validUntil:NOW+29*M,retryAt:NOW+L/2 });
      expect(await resultOf({ directProvider:'antigravity',foreignDirect:true,windows:() => [weekly(75,NOW+L/2)] },agy)).toMatchObject({ state:'unknown',reasonCode:'account_unverified',route:'direct' });
      expect(await resultOf({ directProvider:'antigravity',observedAt:NOW-31*M,windows:() => [weekly(75,NOW+L/2)] },agy)).toMatchObject({ state:'unknown',reasonCode:'incomplete_windows' });
      expect(await resultOf({ none:true },agy)).toMatchObject({ state:'unknown',reasonCode:'source_unavailable' });
    });

    it.each([
      { name:'a proxy route',options:{ routing:{...routable,parent:{mode:'proxy'}} } },
      { name:'a pool that is not accepting',options:{ routing:{...routable,accepting:false} } },
      { name:'a provider the pool does not route',options:{ routing:{...routable,routing:{claude:false,codex:true}} } },
      { name:'an unreachable pool',options:{ routing:new Error('timeout') } },
      { name:'a malformed account list',options:{ poolRows:[poolRow('bad',{kind:null})] } },
      { name:'a duplicate pool account id',options:{ poolRows:[poolRow(),poolRow()] } },
    ])('leaves the route unverified for $name', async ({ options }) => {
      expect(await resultOf({ windows:() => [weekly(10,NOW+L/2)],poolRows:[poolRow()],...options })).toEqual({ ...claude,route:'unknown',state:'unknown',reasonCode:'route_unverified' });
    });

    it('does not verify the pool of another machine, and reads the pool once for all candidates', async () => {
      const t=await open({ windows:() => [weekly(10,NOW+L/2)],poolRows:[poolRow()] });
      try {
        expect((await t.room([claude],'host_other')).results[0]).toMatchObject({ route:'unknown',reasonCode:'route_unverified' });
        expect(t.methods).not.toContain('status.get');
        const both = await t.room([claude,{ providerId:'codex',modelId:'gpt-6.2-sol',familyKey:'sol' },{ ...claude,modelId:'claude-sonnet-next',familyKey:undefined }]);
        expect(both.results.map(r => r.state)).toEqual(['ready','unknown','ready']);
        expect(both.results[1]).toMatchObject({ providerId:'codex',route:'pooled',reasonCode:'no_usable_accounts' });
        expect(both.results[2]).not.toHaveProperty('familyKey');
        expect(t.methods.filter(m => m === 'status.get')).toHaveLength(1);
        expect(JSON.stringify(both)).not.toMatch(/accountId|acct-example|pool-acct/);
      } finally { await t.close(); }
    });

    it('is strict about its input and public to other plugins, and leaves limits.get as it was', async () => {
      const t=await open({ windows:() => [weekly(75,NOW+L/2)],poolRows:[poolRow()] });
      try {
        const call=(input:unknown) => t.harness.behavior.callRpc('limits.room.v2',input as never,asPlugin);
        await expect(call({ hostId,candidates:[] })).rejects.toThrow();
        await expect(call({ candidates:[claude] })).rejects.toThrow();
        await expect(call({ hostId,candidates:[claude,claude] })).rejects.toThrow();
        await expect(call({ hostId,candidates:[{ ...claude,route:'pooled' }] })).rejects.toThrow();
        await expect(call({ hostId,candidates:[claude],extra:1 })).rejects.toThrow();
        await expect(call({ hostId,candidates:Array.from({ length:33 },(_,i) => ({ ...claude,modelId:`m${i}` })) })).rejects.toThrow();
        expect((await t.get({ hostId,roomFor:[pooled] })).roomScores?.[0]).toMatchObject({ state:'known',score:0.5 });
        expect((await t.room([claude])).results[0]).toMatchObject({ state:'ready',score:0.5 });
      } finally { await t.close(); }
    });
  });

  describe('weighs a fresh burst against the previous window\'s pace (10% a day)', () => {
    // A previous week at 70%, read 1 h before its reset: 70% over 7 days less an hour.
    const seed=(db:Parameters<typeof seedPrevious>[0]) => db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-windows',?)")
      .run(JSON.stringify({ 'claude-code\u0000acct-example\u0000Weekly limit':{ last:{ startsAt:START-L,resetsAt:START,observedAt:START-H,usedPercent:70 } } }));
    const read=async (used:number,hoursIn:number,o:Opts={},extra?:(db:Parameters<typeof seedPrevious>[0]) => void) => {
      const t=await open({ observedAt:START+hoursIn*H,windows:() => [weekly(used)],...o });
      try { seed(t.db); extra?.(t.db); vi.setSystemTime(START+hoursIn*H+M); return (await t.get()).accounts[0]!.windows[0]!; }
      finally { await t.close(); }
    };
    it('5% at 1% elapsed stays near the previous pace, not 500%', async () => {
      const w=await read(5,0.01*24*7); // 1.68 h
      expect(w.forecast.method).toBe('previous-window');
      expect(w.forecastPercent!).toBeGreaterThan(74); expect(w.forecastPercent!).toBeLessThan(95);
      expect(w).toMatchObject({ room:true,runsOutAt:null });
    });
    it('a sustained heavy burst still raises it and runs out', async () => {
      const w=await read(60,24);
      expect(w.forecast.method).toBe('previous-window');
      expect(w.forecastPercent!).toBeGreaterThan(150);
      expect(w).toMatchObject({ room:false,runsOutAt:expect.any(Number) });
    });
    it('leaves windows shorter than a week as they are', async () => {
      const fiveHour={ kind:'five-hour',id:'primary',label:'Five-hour limit',usedPercent:5,resetsAt:new Date(NOW+5*H-10*M).toISOString(),model:null };
      const t=await open({ windows:() => [fiveHour] });
      try { expect((await t.get()).accounts[0]!.windows[0]).toMatchObject({ forecast:{ method:'window-average' },forecastPercent:expect.any(Number) }); }
      finally { await t.close(); }
    });
    it('does not switch method or jump at 5% used, even with attributable recent spend', async () => {
      const spend=(db:Parameters<typeof seedPrevious>[0]) => {
        const insert=db.prepare("INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,calls,fresh_in) VALUES (?,'claude-code','claude-sonnet-5-5','standard',0,'p','a',1,1000000)");
        for (let ts=START-8*24*H; ts<START+2*H; ts+=6*H) insert.run(Math.floor(ts/H)*H);
        db.prepare("INSERT INTO usage_raw(key,ts,provider,model,fresh_in) VALUES ('r',?,'claude-code','claude-sonnet-5-5',1000000)").run(START+30*M);
        db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress','{\"done\":true}')").run();
        db.prepare("INSERT INTO source_status(source,state) VALUES ('claude-file','ok'),('bb-events','ok')").run();
      };
      const [four,six]=[await read(4,2,{ outside:true },spend),await read(6,2,{ outside:true },spend)];
      expect([four.forecast.method,six.forecast.method]).toEqual(['previous-window','previous-window']);
      // The two extra points count once and with the weight of their 2 hours: the blend's own step, not a switch of method.
      const asOf=START+2*H, step=2+2/(2*H+2*24*H)*(RESET-asOf);
      expect(six.forecastPercent!-four.forecastPercent!).toBeCloseTo(step,6);
      expect(six.pace!).toBeLessThan(1);
    });
  });

  it('says there is no previous window when it has not watched a reset, and claims no room', async () => {
    const t=await open();
    try {
      expect((await t.get()).accounts[0]!.windows[0]).toMatchObject({ forecastPercent:null,pace:null,runsOutAt:null,room:null,
        forecast:{ method:null,reason:'no-previous-window',usdPerHour:null,usdPerPercent:null } });
    } finally { await t.close(); }
  });

  describe('converts the last week\'s spend to percent only when it is the account\'s alone and complete', () => {
    // A priced call every 6 hours for 8 days, and two in the first two hours of the week.
    const history=(db:Parameters<typeof seedPrevious>[0],extra:{ from?:number;model?:string }={}) => {
      const rows=[]; for (let ts=extra.from ?? NOW-8*24*H; ts<NOW-H; ts+=6*H) rows.push(ts);
      rows.push(START+30*M,START+90*M);
      const insert=db.prepare(`INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,calls,fresh_in) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET calls=calls+1,fresh_in=fresh_in+excluded.fresh_in`);
      const raw=db.prepare("INSERT INTO usage_raw(key,ts,provider,model,fresh_in) VALUES (?,?,?,?,?)");
      for (const ts of rows) { insert.run(Math.floor(ts/H)*H,'claude-code',extra.model ?? 'claude-sonnet-5-5','standard',0,'p','a',1,1_000_000); raw.run(`r${ts}`,ts,'claude-code',extra.model ?? 'claude-sonnet-5-5',1_000_000); }
      db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress','{\"done\":true}')").run();
      db.prepare("INSERT INTO source_status(source,state) VALUES ('claude-file','ok'),('bb-events','ok')").run();
    };
    const early=(used:number) => () => [weekly(used)];
    const steady=() => [weekly(10,NOW+5*24*H)];
    const method=async (o:Opts,seed:(db:Parameters<typeof seedPrevious>[0]) => void=history) => {
      const t=await open({ outside:true,...o });
      try { seed(t.db); return (await t.get()).accounts.find(a => a.accountId==='claude-code\u0000acct-example')!.windows[0]!.forecast; }
      finally { await t.close(); }
    };
    it('early from 3% used without a previous reading, steady with full history', async () => {
      expect(await method({ windows:early(3) })).toMatchObject({ method:'recent-spend',reason:null,usdPerHour:expect.any(Number),usdPerPercent:expect.any(Number) });
      expect(await method({ windows:early(2) })).toMatchObject({ method:null,reason:'no-previous-window' });
      expect(await method({ windows:steady })).toMatchObject({ method:'recent-spend' });
    });
    it('falls back to the window average otherwise', async () => {
      expect(await method({ windows:steady,claudeAccounts:2 })).toMatchObject({ method:'window-average',usdPerHour:null });
      expect(await method({ windows:steady,outside:false })).toMatchObject({ method:'window-average' });
      expect(await method({ windows:steady },db => history(db,{ from:NOW-3*24*H }))).toMatchObject({ method:'window-average' });
      expect(await method({ windows:steady },db => history(db,{ model:'mystery-model' }))).toMatchObject({ method:'window-average' });
      expect(await method({ windows:steady },db => { history(db); db.prepare("UPDATE source_status SET state='degraded' WHERE source='claude-file'").run(); })).toMatchObject({ method:'window-average' });
      expect(await method({ windows:steady },db => { history(db); db.prepare("UPDATE cursor SET value='{\"done\":false}' WHERE name='backfill-progress'").run(); })).toMatchObject({ method:'window-average' });
      expect(await method({ windows:steady },db => { history(db); db.prepare("DELETE FROM source_status WHERE source='bb-events'").run(); })).toMatchObject({ method:'window-average' });
    });
  });

  it('computes as of the measurement and never reports room without evidence', async () => {
    const t=await open({ observedAt:NOW-40*M,windows:() => [weekly(50,NOW+5*24*H),weekly(100,NOW+5*24*H,'Weekly · Fable')] });
    try {
      const [half,out]=(await t.get()).accounts[0]!.windows;
      expect(half).toMatchObject({ asOf:NOW-40*M,elapsedShare:(NOW-40*M-(NOW+5*24*H-L))/L,room:false,forecast:{ method:'window-average' } });
      expect(half!.pace).toBeCloseTo(0.5/half!.elapsedShare!);
      expect(out).toMatchObject({ key:'Weekly · Fable',room:false,forecast:{ reason:'exhausted' } });
    } finally { await t.close(); }
  });

  it('reports a window or an account it no longer hears about as stale, with no room', async () => {
    const t=await open({ windows:call => call<2 ? [weekly(10,NOW+5*24*H),weekly(20,NOW+5*24*H,'Weekly · Fable')] : [weekly(10,NOW+5*24*H)] });
    try {
      expect((await t.get()).accounts[0]!.windows.map(w => w.room)).toEqual([true,true]);
      vi.setSystemTime(NOW+61_000); await t.get();
      await vi.waitFor(async () => expect((await t.get()).accounts[0]!.windows[1]).toMatchObject({ stale:true,seenAt:NOW,asOf:NOW,room:null }));
      expect((await t.get()).accounts[0]!.windows[0]).toMatchObject({ stale:false,room:true });
    } finally { await t.close(); }
    const never=new Promise<never>(() => {});
    vi.useFakeTimers({ toFake:['Date'] }); vi.setSystemTime(NOW);
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:{ projects:{ list: async () => [] },plugins:{ experimental_discoverRpc: async () => [{ pluginId:'provider-claude-code' }],callRpc: () => never } } as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-last',?)").run(JSON.stringify({ at:NOW-H,accounts:[{ providerId:'claude-code',label:'Claude Code',plan:null,status:'ok',message:null,observedAt:NOW-H,
      windows:[{ id:'w',label:'Weekly limit',kind:'weekly',usedPercent:10,resetsAt:NOW+5*24*H,model:null }] }] }));
    registerRpc(bb,db,bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' } }) as never);
    try { expect((await harness.behavior.callRpc('limits.get',{},asPlugin) as z.infer<typeof limitsGetSchema>).accounts[0]).toMatchObject({ stale:true,windows:[{ room:null }] }); }
    finally { await harness.lifecycle.dispose(); vi.useRealTimers(); }
  });
});

describe('batched reads over RPC', () => {
  const call=(key: string,threadId: string,ts: number,freshIn: number,projectId='p') => ({ key,ts,threadId,projectId,provider:'claude-code',model:'claude-sonnet-5-5',tier:'standard',tierRaw:'',promptTokens:400000,band:2,conv:'',freshIn,cacheRead:0,cacheWriteShort:0,cacheWriteLong:0,output:0,reasoning:0,turnId:null,source:'claude-file' as const,flags:0 });
  type Page={ items:{ threadId:string; title:string; childCount:number; total:{ tokens:{ freshIn:number } } }[]; hasMore:boolean };
  it('lists large contexts by hourly cost, pages one ranking and sums spans with descendants', async () => {
    const { harness,db }=setup();
    try {
      const store=createStore(db), now=Date.now();
      for (const [id,parent] of [['a',''],['b',''],['c',''],['d',''],['kid','a']]) store.noteThread({ id:id!,providerId:'claude-code',title:`Title ${id}`,parentThreadId:parent });
      store.applyRows([call('a','a',now-4000,100),call('b','b',now-3000,300),call('c','c',now-2000,200),call('d','d',now-1000,200),{ ...call('kid','kid',now-5000,50,'other'),conv:'sub:x' }]);
      const list=await harness.behavior.callRpc('watchlist',{}) as { items:{ threadId:string; title:string; callsLastHour:number; lastCallAt:number; costLastHourUsd:number }[] };
      expect(list.items.map(i => [i.threadId,i.title,i.callsLastHour,i.lastCallAt])).toEqual([['b','Title b',1,now-3000],['d','Title d',1,now-1000],['c','Title c',1,now-2000],['a','Title a',1,now-4000]]);
      const page=(offset: number,projectId?: string) => harness.behavior.callRpc('topThreads',{ range:'week',offset,limit:1,...(projectId ? { projectId } : {}) }) as Promise<Page>;
      const four=async (projectId?: string) => { const all=[]; for (let i=0;i<4;i++) all.push(await page(i,projectId)); return all; };
      const whole=await harness.behavior.callRpc('topThreads',{ range:'week',offset:0,limit:50 }) as Page;
      const paged=await four();
      expect(paged.flatMap(p => p.items.map(i => i.threadId))).toEqual(whole.items.slice(0,4).map(i => i.threadId));
      expect(whole.items.map(i => i.threadId)).toEqual(['b','c','d','a','kid']);
      expect(whole.items[3]).toMatchObject({ childCount:1,total:{ tokens:{ freshIn:150 } } });
      expect((await four('other')).flatMap(p => p.items.map(i => i.threadId))).toEqual(['kid']);
      store.applyRows([call('lead','a',now-10,1000)]);
      expect((await page(0)).items[0]!.threadId).toBe('a');
      const spans=[{ threadId:'a',from:now-6000,to:now-4500 },{ threadId:'a',from:now-4200,to:null }];
      for (const [includeDescendants,freshIn,threadCount] of [[false,1100,1],[true,1150,2]] as const) {
        await expect(harness.behavior.callRpc('costs.sum',{ spans,includeDescendants })).resolves.toMatchObject({ threadCount,cost:{ tokens:{ freshIn } } });
      }
    } finally { await harness.lifecycle.dispose(); }
  });
});

describe('delivery.page', () => {
  const D=86_400_000, now=Date.parse('2026-12-24T12:30:00Z'), iso=(n:number)=>new Date(n).toISOString();
  const bytes=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
  type Report=Awaited<ReturnType<typeof economics>>;
  /** One closed task with one merged PR for each age in days; usage is recorded from `recorded` days ago. */
  async function read(ages:number[],recorded=40) {
    const cards=ages.map((age,i)=>{const at=now-age*D;return {key:`EXA-${i+1}`,title:'Example',type:'task',closedAt:iso(at),outcome:'done',statuses:[{status:'planning',from:iso(at-3_600_000),to:iso(at)},{status:'done',from:iso(at),to:null}],sessions:[],reviews:[],prs:[{repository:'owner/repo',number:i+1,url:`https://example.com/${i+1}`,role:'delivers',state:'merged',mergedAt:iso(at-1000)}],gaps:[]};});
    const sdk={plugins:{list:async()=>({plugins:[{id:'work-board',enabled:true,version:'0.257.0'}]}),callRpc:async({method}:{method:string})=>method==='listProjects'?{projects:[{id:'tracker',linkedBbProjectId:'proj_example'}]}:{cards,nextCursor:null}},threads:{list:async()=>[]}};
    const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos',sdk:sdk as never });
    const db=bb.storage.database(); bb.storage.migrate(db,MIGRATIONS);
    registerRpc(bb,db,bb.settings.define({ rawRetentionDays:{ type:'number',default:30,label:'Raw' }, referenceModel:{ type:'string',default:'claude-sonnet-5-5',label:'Reference' }, includeOutsideBb:{ type:'boolean',default:false,label:'Outside' }, priceOverrides:{ type:'string',default:'{}',label:'Overrides' } }));
    db.prepare('INSERT INTO usage_hourly(hour) VALUES (?)').run(now-recorded*D);
    const clock=vi.spyOn(Date,'now').mockReturnValue(now);
    try {
      const page=await harness.behavior.callRpc('delivery.page',{projectId:'tracker',range:'week'}) as Omit<Report,'previous'>&{previous:Omit<Report['previous'],'cards'|'prs'>&{prCount:number};timeZone:string};
      const full=await economics(db,sdk as never,{projectId:'tracker',from:page.current.from,to:page.current.to},{now,rawRetentionDays:30,overrides:{},priceOverridesError:null,recordedFrom:recordedFrom(db,now)},{from:Date.parse(page.previous.from),to:Date.parse(page.previous.to)});
      const published=await harness.behavior.callRpc('delivery.economics.v1',{projectId:'tracker',from:page.previous.from,to:page.previous.to}) as Report;
      return { page,full:{...full,timeZone:page.timeZone},published };
    } finally { clock.mockRestore(); await harness.lifecycle.dispose(); }
  }
  it.each([
    ['both periods filled',[1,2,8,9],40,{current:2,previous:2}],
    ['PRs merged only in the previous period',[8,9],40,{current:0,previous:2}],
    ['an unavailable comparison',[1],1,{current:1,previous:0}],
  ])('sends the previous period without its rows: %s', async (_name,ages,recorded,count) => {
    const { page,full,published }=await read(ages,recorded);
    const { cards,prs,...aggregates }=full.previous;
    expect([full.current.prs.length,prs.length,cards.length]).toEqual([count.current,count.previous,count.previous]);
    expect(page).toEqual({...full,previous:{...aggregates,prCount:count.previous}});
    expect(bytes(full)-bytes(page)).toBe(bytes(cards)+bytes(prs)+'"cards":,"prs":,'.length-`"prCount":${prs.length},`.length);
    expect(page.previous.available).toBe(recorded===40);
    if(!page.previous.available) expect(page.previous.doneCards).toBeNull();
    // The public report keeps every row of the same window.
    expect(published.current.prs).toHaveLength(count.previous);
    expect(published.current.cards).toHaveLength(count.previous);
  });
});
