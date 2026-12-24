import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { expect, it } from 'vitest';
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
    expect((await harness.behavior.callRpc('config.get',{}) as {values:Record<string,unknown>}).values).not.toHaveProperty('rollupRetentionDays');
  } finally {await harness.lifecycle.dispose();}
});
