import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { declarations, example } from './export-artifacts.js';
import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { rangeSchema, type Cost } from './contract.js';
import { deliveryInput } from './delivery-contract.js';
import type { registerRpc } from './rpc.js';
import type { JournalEntry } from './alerts/run.js';

export function registerCli(bb: BbPluginApi, api: Pick<ReturnType<typeof registerRpc>, 'status' | 'summary' | 'wakeCost' | 'limits' | 'limits.preferred.v1' | 'delivery.economics.v1' | 'deliveryExport'>, alerts: (limit: number) => JournalEntry[]) {
  const pct = (v: number | null) => (v === null ? '?' : `${Math.round(v * 100)}%`);
  const when = (ms: number | null) => (ms === null ? '?' : `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
  const money = (c: Cost) => `${c.usd === null ? '?' : '$'+c.usd.toFixed(4)}${c.partial ? ' (partial)' : ''}${c.estimated ? ' ~' : ''}`;
  const clean = (s: string) => s.replace(/\s+/g,' ').slice(0,160);
  type Period = Awaited<ReturnType<typeof api['delivery.economics.v1']>>['current'];
  const known = (v: number | null, unit = '') => (v === null ? '?' : `${v}${unit}`);
  const note = (c: { partial: boolean; reasons: string[] }) => (c.partial ? ` (partial: ${c.reasons.join(', ')})` : '');
  const split = (c: Period['cards'][number]) => (c.timeSplit ? `; owner wait ${c.timeSplit.ownerWaitMs} ms; pause ${c.timeSplit.pauseMs} ms; other ${c.timeSplit.otherMs} ms${note(c.timeSplit.coverage)}` : '');
  const cardTime = ({ shares, samples, coverage }: Period['cardTime']) =>
    `  Card time: ${shares ? `agent work ${pct(shares.work)}; owner wait ${pct(shares.ownerWait)}; pause ${pct(shares.pause)}; other ${pct(shares.other)}` : '?'}; tasks ${samples}${note(coverage)}`;
  const prPath = (s: Period['prSummary']) => {
    const median = (x: Period['prSummary']['buildMs'], unit = '') => `${known(x.value, unit)}${x.partial ? ' (partial)' : ''}`;
    return `  PR path: merged ${s.merged}; median open to merge ${median(s.openToMergeMs, ' ms')}; changed lines ${median(s.changedLines)}; files ${median(s.changedFiles)}; CI builds ${median(s.buildMs, ' ms')}; machine wait ${median(s.queueMs, ' ms')}; CI reruns ${known(s.reruns.total)} in ${known(s.reruns.prs)} of ${s.merged} PRs${s.reruns.partial ? ' (partial)' : ''}`;
  };
  const prTimes = (p: Period['prs'][number]) =>
    `; open to merge ${known(p.openToMergeMs, ' ms')}; +${known(p.additions)} -${known(p.deletions)}, files ${known(p.changedFiles)}; CI builds ${known(p.buildMs, ' ms')}; machine wait ${known(p.queueMs, ' ms')}; reruns ${known(p.reruns)}${p.ciPartial ? ' (partial CI)' : ''}`;
  bb.cli.register(defineCli({ name: 'tokenomos', summary: 'Token usage and API-equivalent costs', commands: {
    'delivery-export': cliCommand({ summary: 'Export delivery data for local scripts', options: { project:{type:'string',required:true,description:'Work Board tracker ID'}, from:{type:'string',required:true,description:'Start timestamp'}, to:{type:'string',required:true,description:'Exclusive end timestamp'}, out:{type:'string',required:true,description:'New absolute output directory'} }, async run(i) {
      const out=i.options.out as string;
      if(!isAbsolute(out)) throw new Error('Output directory must be absolute');
      const input=deliveryInput.parse({projectId:i.options.project,from:i.options.from,to:i.options.to});
      const result=await api.deliveryExport(input);
      await mkdir(out);
      for(const [name,rows] of Object.entries({cards:result.cards,sessions:result.sessions,managers:result.managers,prs:result.prs,spend:result.spend})) {
        const chunks:string[]=[];
        for(let n=0;n<rows.length;n+=200) { chunks.push(rows.slice(n,n+200).map(row=>JSON.stringify(row)+'\n').join('')); await new Promise<void>(resolve=>setImmediate(resolve)); }
        await writeFile(join(out,name+'.jsonl'),chunks.join(''));
      }
      await writeFile(join(out,'types.d.ts'),declarations);
      await writeFile(join(out,'example.ts'),example);
      await writeFile(join(out,'manifest.json'),JSON.stringify(result.manifest,null,2)+'\n');
      return {exitCode:0,stdout:out};
    } }),
    'delivery-economics': cliCommand({ summary: 'Delivery economics for a Work Board tracker', options: { project:{type:'string',required:true,description:'Work Board tracker ID'}, from:{type:'string',required:true,description:'Start timestamp'}, to:{type:'string',required:true,description:'Exclusive end timestamp'}, json:{type:'boolean',description:'Return JSON'} }, async run(i) {
      const input=deliveryInput.parse({projectId:i.options.project,from:i.options.from,to:i.options.to});
      const r=await api['delivery.economics.v1'](input);
      if(i.options.json) return {exitCode:0,stdout:JSON.stringify(r)};
      const lines=[`Tracker ${r.trackerId}; project ${r.bbProjectId ?? 'unknown'}`]; for(const p of [r.current,r.previous]) { lines.push(`${p.from} – ${p.to}: ${p.available ? `project ${p.projectSpend ? money(p.projectSpend) : '?'}; direct ${p.directSpend ? money(p.directSpend) : '?'}; coordination ${p.coordination ? money(p.coordination) : '?'}; done ${p.doneCards ?? '?'}; full cost ${p.fullCostPerDoneCardUsd === null ? '?' : '$'+p.fullCostPerDoneCardUsd.toFixed(4)}${p.fullCostCoverage.partial ? ' (partial)' : ''}` : 'unavailable'}${p.coverage.reasons.length ? ` (${p.coverage.reasons.join(', ')})` : ''}`); if(!p.available) continue; lines.push(`  Cards: ${p.cards.length}; PRs: ${p.prs.length}${p.prCoverage.partial ? ' (partial: '+p.prCoverage.reasons.join(', ')+')' : ''}`); lines.push(cardTime(p.cardTime), prPath(p.prSummary)); for(const c of p.cards) lines.push(`    ${clean(c.key)} ${clean(c.title)}: ${money(c.directCost)}; cycle ${c.cycleMs ?? '?'} ms; work ${c.workMs ?? '?'} ms${split(c)}; sessions ${c.sessionCount ?? '?'}${c.coverage.partial ? ' (partial: '+c.coverage.reasons.join(', ')+')' : ''}`); for(const pr of p.prs) lines.push(`    PR ${clean(pr.repository)}#${pr.number} [${clean(pr.cards.map(c => c.key).join(', '))}]: ${money(pr.cost)}${pr.split ? ' (split)' : ''}${prTimes(pr)}`); for(const role of p.roles) lines.push(`    ${clean(role.role)}: ${money(role.total)}; sessions ${role.sessions}; median $${role.medianUsd.value ?? '?'}; p90 $${role.p90Usd.value ?? '?'}; median work ${role.medianWorkMs.value ?? '?'} ms; lifetime ${role.medianLifetimeMs.value ?? '?'} ms; tokens ${role.medianTokens.value ?? '?'}${role.medianUsd.partial ? ' (partial)' : ''}`); if(p.losses) { lines.push(`  Losses: canceled cards ${money(p.losses.canceled.cost)}; cards ${p.losses.canceled.cards}`, `  Losses: failed sessions ${p.losses.failed ? `${money(p.losses.failed.cost)}; sessions ${p.losses.failed.sessions}` : '?'}`); } else lines.push('  Losses: canceled cards ?', '  Losses: failed sessions ?'); if(p.models.length) lines.push('  The model comparison is not direct: harder cards more often go to stronger models.'); for(const m of p.models) lines.push(`  Model ${m.role} ${clean(m.model)}: sessions ${m.sessions}${m.reviewed === null ? '' : `; reviewed tasks ${m.reviewed}`}; ${m.medianUsd === null ? 'not enough data' : `${m.role === 'executor' ? `first approval ${pct(m.firstApprovalFraction)} (${m.firstApprovals} of ${m.reviewed})` : 'first approval not measured'}; median ${m.medianUsd.value === null ? '?' : '$'+m.medianUsd.value.toFixed(4)}${m.medianUsd.partial ? ' (partial)' : ''}${m.medianUsd.estimated ? ' ~' : ''}; median work ${m.medianWorkMs?.value ?? '?'} ms${m.medianWorkMs?.partial ? ' (partial)' : ''}`}`); lines.push(`  Quality: first approval ${p.quality.firstApprovalFraction === null ? '?' : pct(p.quality.firstApprovalFraction)}; ${p.quality.firstApprovals ?? '?'} first approvals, ${p.quality.reviewed ?? '?'} reviewed, ${p.quality.withoutVerdict ?? '?'} without verdict; rework ${p.quality.rework ? money(p.quality.rework) : '?'}${p.quality.coverage.partial ? ' (partial: '+p.quality.coverage.reasons.join(', ')+')' : ''}`); } return {exitCode:0,stdout:lines.join('\n')};
    } }),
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
