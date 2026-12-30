import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { expect, it } from 'vitest';
import { bandOf } from './contract.js';
import { MIGRATIONS } from './store/schema.js';
import plugin from './server.js';

it('validates price settings with the pricing parser before saving', async () => {
  const { bb,harness }=createFakePluginHost({ pluginId:'tokenomos' });
  try {
    plugin(bb);
    for (const priceOverrides of ['{"model":null}','{"model":{"input":-1}}','{"model":{"input":100001}}','{"model":{"unknown":1}}','[]','not json']) {
      await expect(harness.behavior.setSettings({priceOverrides})).rejects.toThrow();
    }
    await harness.behavior.setSettings({priceOverrides:'{"claude-sonnet-5-5":{"input":7,"output":17}}'});
    await harness.behavior.setSettings({priceOverrides:'{}'});
  } finally { await harness.lifecycle.dispose(); }
});


it('prunes raw records on schedule and by RPC while preserving old hourly totals', async () => {
  const {bb,harness}=createFakePluginHost({pluginId:'tokenomos'});
  try {
    plugin(bb);
    const db=bb.storage.database(), now=Date.now(), day=86_400_000;
    const raw=db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model) VALUES (?,?,?,?,?,?)");
    const hourly=db.prepare("INSERT INTO usage_hourly(hour,provider,model,project_id,thread_id,calls) VALUES (?,?,?,?,?,1)");
    hourly.run(now-500*day,'claude-code','example','p','t');
    raw.run('old',now-31*day,'t','p','claude-code','example');
    raw.run('fresh',now-29*day,'t','p','claude-code','example');
    await harness.behavior.runSchedule('prune');
    expect(db.prepare('SELECT key FROM usage_raw').all()).toEqual([{key:'fresh'}]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_hourly').get()).toEqual({n:1});
    raw.run('old-again',now-31*day,'t','p','claude-code','example');
    await harness.behavior.callRpc('prune',{});
    expect(db.prepare('SELECT key FROM usage_raw').all()).toEqual([{key:'fresh'}]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_hourly').get()).toEqual({n:1});
  } finally {await harness.lifecycle.dispose();}
});

it('recomputes saved compactions with raw calls on startup after upgrade without touching pruned ones', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'tokenomos' });
  try {
    const db = bb.storage.database(), now = Date.now(), hour = 3_600_000;
    bb.storage.migrate(db, MIGRATIONS);
    db.prepare("INSERT INTO threads(id,project_id,provider_id,title) VALUES ('t-claude','p','claude-code','Claude'),('t-openai','p','codex','OpenAI'),('t-pruned','p','claude-code','Pruned')").run();
    const raw = db.prepare("INSERT INTO usage_raw(key,ts,thread_id,project_id,provider,model,tier,prompt_tokens,band) VALUES (?,?,?,?,?,?,?,?,?)");
    const cmp = db.prepare("INSERT INTO compactions(id,thread_id,at,seq,before_tokens,after_tokens,before_known,after_known,own_cost_known) VALUES (?,?,?,?,?,?,1,1,1)");
    const eff = db.prepare("INSERT INTO compaction_effect(compaction_id,model,tier,band,calls_hit,calls_miss,calls_cross,first_gap_hit) VALUES (?,?,?,?,?,?,?,?)");

    // Pre-upgrade Claude compaction across 100K/272K with raw calls retained.
    raw.run('c0', now - 3 * hour, 't-claude', 'p', 'claude-code', 'claude-opus-5-6', 'standard', 120_000, bandOf(120_000));
    for (let i = 1; i <= 5; i++) raw.run(`c${i}`, now - hour + i, 't-claude', 'p', 'claude-code', 'claude-opus-5-6', 'standard', 200_000, bandOf(200_000));
    cmp.run('cmp-claude', 't-claude', now - 2 * hour, 1, 200_000, 20_000);
    eff.run('cmp-claude', 'claude-opus-5-6', 'standard', 1, 0, 0, 5, 1);

    // Pre-upgrade OpenAI compaction: 100K crossings (same price) and a 272K crossing (different price).
    raw.run('o0', now - 3 * hour, 't-openai', 'p', 'codex', 'gpt-6.2-sol', 'standard', 60_000, bandOf(60_000));
    for (let i = 1; i <= 5; i++) raw.run(`o1-${i}`, now - 2 * hour + i, 't-openai', 'p', 'codex', 'gpt-6.2-sol', 'standard', 80_000, bandOf(80_000));
    raw.run('o2', now - hour, 't-openai', 'p', 'codex', 'gpt-6.2-sol', 'standard', 200_000, bandOf(200_000));
    cmp.run('cmp-openai', 't-openai', now - 2 * hour, 1, 200_000, 20_000);
    eff.run('cmp-openai', 'gpt-6.2-sol', 'standard', 0, 0, 0, 5, 1);
    eff.run('cmp-openai', 'gpt-6.2-sol', 'standard', 1, 0, 0, 1, 0);

    // Pre-upgrade pruned compaction with no raw rows remaining.
    cmp.run('cmp-pruned', 't-pruned', now - 40 * 24 * hour, 1, 200_000, 20_000);
    eff.run('cmp-pruned', 'claude-opus-5-6', 'standard', 1, 0, 0, 2, 0);

    plugin(bb);

    const summary = await harness.behavior.callRpc('summary', { range: 'week', by: 'provider', compactions: true }) as {
      compactions: Array<{ id: string; saving: { usd: number | null; partial: boolean } }>;
    };
    const byId = Object.fromEntries(summary.compactions.map(c => [c.id, c.saving]));
    expect(byId['cmp-claude'].partial).toBe(false);
    expect(byId['cmp-claude'].usd!).toBeGreaterThan(0);
    expect(byId['cmp-openai'].partial).toBe(true);
    expect(byId['cmp-openai'].usd!).toBeGreaterThan(0);
    expect(db.prepare("SELECT calls_cross FROM compaction_effect WHERE compaction_id='cmp-pruned'").get()).toEqual({ calls_cross: 2 });
  } finally { await harness.lifecycle.dispose(); }
});
