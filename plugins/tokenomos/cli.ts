import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { rangeSchema, type Cost } from './contract.js';
import type { registerRpc } from './rpc.js';
import type { JournalEntry } from './alerts/run.js';

export function registerCli(bb: BbPluginApi, api: Pick<ReturnType<typeof registerRpc>, 'status' | 'summary' | 'wakeCost' | 'limits' | 'limits.preferred.v1'>, alerts: (limit: number) => JournalEntry[]) {
  const pct = (v: number | null) => (v === null ? '?' : `${Math.round(v * 100)}%`);
  const when = (ms: number | null) => (ms === null ? '?' : `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  const money = (c: Cost) => `${c.usd === null ? '?' : '$'+c.usd.toFixed(4)}${c.partial ? ' (partial)' : ''}${c.estimated ? ' ~' : ''}`;
  const clean = (s: string) => s.replace(/\s+/g,' ').slice(0,160);
  bb.cli.register(defineCli({ name: 'tokenomos', summary: 'Token usage and API-equivalent costs', commands: {
    'wake-cost': cliCommand({summary:'Estimate the cost of waking an idle thread',positionals:[{name:'threadId',description:'BB thread id',required:true}],options:{json:{type:'boolean',description:'Return JSON'}},async run(i){
      const r=await api.wakeCost({threadId:i.positionals.threadId as string});
      const unknown=r.contextTokens===null;
      return {exitCode:0,stdout:i.options.json?JSON.stringify(r):`${clean(r.threadId)}: ${unknown?'unknown context':`${r.contextTokens} tokens; estimated cold ${r.coldCostUsd===null?'?':'$'+r.coldCostUsd.toFixed(4)}; warm ${r.warmCostUsd===null?'?':'$'+r.warmCostUsd.toFixed(4)}`}\nTTL: ${r.ttlMinutes} min (${r.ttlSource}${r.ttlSource==='assumed'?', estimate':''}); cache ${r.cacheLikelyExpired===null?'unknown':r.cacheLikelyExpired?'likely expired':'likely warm'}`};
    }}),
    alerts: cliCommand({ summary: 'Journal of long-running session alerts, newest first', options: { limit: { type: 'integer', min: 1, max: 1000, default: 20, description: 'Records to show (default: 20)' }, json: { type: 'boolean', description: 'Return JSON' } }, async run(i) {
      const entries = alerts(i.options.limit ?? 20);
      if (i.options.json) return { exitCode: 0, stdout: JSON.stringify(entries) };
      const lines = entries.map(e => `${when(e.at)}  ${e.threadId}  ${clean(e.title)}: ${e.criterion === 'duration' ? `turn running ${e.value} min (limit ${e.threshold})` : `context ${e.value} tokens (limit ${e.threshold})`}; `
        + `${e.recipient === 'manager' ? 'message' : 'push'} ${e.delivery ?? 'unknown'}${e.delivery === 'sent' || e.delivery === 'unconfirmed' ? ` to ${e.recipient}` : ''}${e.delivery === 'sent' ? `, this reason ${e.inPush ? 'included' : 'not included'}` : ''}${e.delivery === 'pending' && e.error ? ` (${clean(e.error)})` : ''}`);
      return { exitCode: 0, stdout: lines.join('\n') || 'No alerts yet.' };
    } }),
    limits: cliCommand({ summary: 'Provider limit windows: pace, forecast, and the heavy-model share of their API-equivalent cost', options: { json: { type: 'boolean', description: 'Return JSON' } }, async run(i) {
      const r = await api.limits({});
      if (i.options.json) return { exitCode: 0, stdout: JSON.stringify(r) };
      const lines = r.accounts.length ? [] : ['No plugin reports provider limits (provider-usage.v1).'];
      for (const a of r.accounts) {
        lines.push(`${clean(a.label)} [${a.providerId}]${a.plan ? ` ${clean(a.plan)}` : ''}: ${a.stale ? `stale, last known data from ${when(a.observedAt)}` : a.status}${a.message ? ` (${clean(a.message)})` : ''}`);
        for (const w of a.windows) {
          const pace = w.usedPercent >= 100 ? 'exhausted until reset' : w.runsOutAt !== null ?`runs out ${when(w.runsOutAt)}` : w.forecastPercent !== null ? `~${Math.round(w.forecastPercent)}% at reset` : 'no forecast';
          const u = w.usage;
          const cost = !u ? '' : `; $${(u.heavy.usd + u.other.usd).toFixed(2)} API-equivalent, heavy ${pct(u.heavyShare)} of cost, ${u.heavy.calls}/${u.heavy.calls + u.other.calls} calls heavy`
            + (u.usdPerPercent === null ? '' : `, $${u.usdPerPercent.toFixed(2)} per 1%`) + (u.partial ? ' (partial)' : '');
          lines.push(`  ${clean(w.label)}: ${w.usedPercent}% used, ${pct(w.elapsedShare)} of window elapsed, resets ${when(w.resetsAt)}; ${pace}${cost}`);
        }
      }
      lines.push(`Heavy models: ${r.heavyModels.join(', ')}; ${r.heavyTarget === null ? 'no target set' : `target: under ${Math.round(r.heavyTarget * 100)}% of cost`}.`);
      return { exitCode: 0, stdout: lines.join('\n') };
    } }),
    preferred: cliCommand({ summary: 'The provider to prefer now: the most quota left for the time until its limit resets, among all providers this machine sees', options: { host: { type: 'string', description: 'Host id (default: this machine)' }, json: { type: 'boolean', description: 'Return JSON' } }, async run(i) {
      const r = await api['limits.preferred.v1']({ ...(i.options.host ? { hostId: i.options.host as string } : {}) });
      if (i.options.json) return { exitCode: 0, stdout: JSON.stringify(r) };
      const lines = [r.preferred ? `Preferred: ${clean(r.preferred.providerId)} (${r.preferred.route}, score ${r.preferred.score.toFixed(2)})` : 'Preferred: none, no provider has confirmed room now.'];
      for (const p of r.providers) lines.push(`  ${clean(p.providerId)} [${p.route}]: ${p.state === 'ready' ? `ready, score ${p.score.toFixed(2)}, valid until ${when(p.validUntil)}`
        : p.state === 'exhausted' ? `exhausted, room again ${p.retryAt === null ? 'at an unverified time' : when(p.retryAt)}` : `unknown (${p.reasonCode})`}`);
      if (!r.providers.length) lines.push('  No provider reports limits for this machine.');
      return { exitCode: 0, stdout: lines.join('\n') };
    } }),
    status: cliCommand({ summary: 'Sources and storage status', options: { json: { type: 'boolean', description: 'Return JSON' } }, async run(i) {
      const r = await api.status({});
      return { exitCode: 0, stdout: i.options.json ? JSON.stringify(r) : [`Backfill: ${r.backfill.processedThreads}/${r.backfill.totalThreads} threads; ${r.backfill.done ? 'complete' : 'history is loading, numbers are incomplete'}`, `Disk: ${r.disk.bytes} bytes; degraded threads: ${r.degradedThreads}`, ...(r.loop ? [`Event loop (last minute): p99 ${r.loop.p99Ms.toFixed(1)} ms; max ${r.loop.maxMs.toFixed(1)} ms`] : []), ...r.sources.slice(0,50).map(s => `${clean(s.id)}: ${s.rows} rows; ${clean(s.state)}; last ingest ${s.lastIngestAt === null ? 'never' : new Date(s.lastIngestAt).toISOString()}`)].join('\n') };
    } }),
    summary: cliCommand({ summary: 'Costs by provider and model', options: { range: { type: 'enum', values: rangeSchema.options, description: 'Time range (default: week)' }, json: { type: 'boolean', description: 'Return JSON' } }, async run(i) {
      const range = i.options.range ?? 'week';
      const providers = await api.summary({ range,by: 'provider' }), models = await api.summary({ range,by: 'model' });
      if (i.options.json) return { exitCode: 0, stdout: JSON.stringify({ providers,models }) };
      const providerRows = providers.breakdown.map(b => `${clean(b.key)}: ${money(b.cost)}; ${b.calls} calls`);
      const bounded = (lines: string[], max: number) => lines.length <= max ? lines : [...lines.slice(0,max-1), `  and ${lines.length-max+1} more rows`];
      // Reserve space for every named/Other row before spending any lines on members.
      const breakdown = models.breakdown;
      const visible = breakdown.length > 40 ? breakdown.slice(0,39) : breakdown;
      const available = 40 - visible.length - (visible.length < breakdown.length ? 1 : 0);
      const memberCount = visible.reduce((n,b) => n + (b.members?.length ?? 0), 0);
      const cappedCount = visible.reduce((n,b) => n + Math.min(3,b.members?.length ?? 0), 0);
      let memberBudget = cappedCount === memberCount && cappedCount <= available ? available : Math.max(0, available-1);
      let shownMembers = 0;
      const modelRows = visible.flatMap(b => {
        const members = (b.members ?? []).slice(0,Math.min(3,memberBudget));
        memberBudget -= members.length; shownMembers += members.length;
        return [`${clean(b.key)}: ${money(b.cost)}; ${b.calls} calls`, ...members.map(m => `  ${clean(m.model)}: ${money(m.cost)}; ${m.calls} calls`)];
      });
      if (memberCount > shownMembers && available > 0) modelRows.push(`  and ${memberCount-shownMembers} more models`);
      if (visible.length < breakdown.length) modelRows.push(`  and ${breakdown.length-visible.length} more rows`);
      return { exitCode: 0, stdout: [`${range}: ${money(providers.totals)}`, 'Providers:', ...bounded(providerRows,16), 'Models:', ...bounded(modelRows,40)].join('\n') };
    } }),
  } }));
}
