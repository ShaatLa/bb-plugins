import type { Run } from "./ci-insights";
import type { GitHubRequest } from "./metrics";
import type { HistoryBudget } from "./ci-history-loader";
import { QuotaDeferred } from "./github-usage";

/** Test helpers shared by the history loader tests and simulations: a fake GitHub listing and a rolling-hour send budget. */
export const HOUR = 3_600_000, DAY = 86_400_000;

export const runAt = (id: number, time: number, conclusion = "success") => ({ id, created_at: new Date(Math.floor(time / 1000) * 1000).toISOString(), conclusion }) as Run;

export const createdOf = (path: string) => new URL(path, "https://api.github.com").searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
export const pageOf = (path: string) => Number(new URL(path, "https://api.github.com").searchParams.get("page"));

/** A rolling hour of sends against a capacity, as the GitHub quota meters background traffic. */
export function createMeter(capacity: number, now: () => number) {
  const sent: number[] = [];
  let all = 0;
  const used = () => { const at = now(); while (sent.length && sent[0]! <= at - HOUR) sent.shift(); return sent.length; };
  const freeAt = (sends: number) => {
    if (sends > capacity) return Infinity;
    used();
    const excess = sent.length - (capacity - sends);
    return excess <= 0 ? now() : sent[excess - 1]! + HOUR;
  };
  const budget: HistoryBudget = { fits: (sends) => freeAt(sends) <= now(), freeAt };
  return {
    budget, freeAt, used, capacity,
    /** One send; refused as the quota would when the hour is full. */
    charge() { if (used() >= capacity) throw new QuotaDeferred({ reason: "live-headroom", until: sent[sent.length - capacity]! + HOUR }); sent.push(now()); all++; },
    /** Every send ever charged (the rolling hour forgets). */
    total: () => all,
  };
}

/**
 * A fake GitHub run listing that honours `created`, `page` and `per_page`, and the instant of observation: runs created after the read are not returned,
 * even when the requested range ends in the future. `runs` may change between reads.
 */
export function createListing(world: { runs: Run[] }, options: { log?: string[]; meter?: ReturnType<typeof createMeter>; now?: () => number; onSend?: (path: string) => void } = {}): GitHubRequest {
  return async (path) => {
    options.meter?.charge();
    const observed = (options.now ?? Date.now)();
    options.log?.push(path);
    options.onSend?.(path);
    const [since, until] = createdOf(path), page = pageOf(path), per = 100;
    const selected = world.runs.filter((run) => { const time = Date.parse(run.created_at); return time >= since && time <= until && time <= observed; }).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    return { body: { total_count: selected.length, workflow_runs: selected.slice((page - 1) * per, page * per) }, hasNext: page * per < selected.length };
  };
}
