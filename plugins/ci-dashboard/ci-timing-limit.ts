import { z } from "zod";
import type { Run } from "./ci-insights";

export const timingMetricSchema = z.enum(["median", "average", "p95"]);
export type TimingMetric = z.infer<typeof timingMetricSchema>;
export const timingSelectorSchema = z.object({ repository: z.string().min(1), workflowId: z.number().int().positive(), event: z.string().trim().min(1).max(100).regex(/^[a-z0-9_]+$/).refine((value) => value !== "all", "Select a concrete event") });
export const timingSettingSchema = z.discriminatedUnion("key", [
  z.object({ key: z.literal("metric"), value: timingMetricSchema }),
  z.object({ key: z.literal("minutes"), value: z.number().finite().positive().nullable() }),
]);

/** Latest distinct successful timed runs, ordered by completion, never by creation. */
export function timingWindow(runs: Run[], workflowId: number, event: string, before = Infinity) {
  const sorted = runs.filter((run) => run.workflow_id === workflowId && run.event === event && run.conclusion === "success" && run.run_started_at && run.updated_at)
    .filter((run) => {
      const start = Date.parse(run.run_started_at!), end = Date.parse(run.updated_at!);
      return Number.isFinite(start) && Number.isFinite(end) && start >= Date.parse(run.created_at) && end >= start && end <= before;
    }).sort((a, b) => Date.parse(b.updated_at!) - Date.parse(a.updated_at!) || b.id - a.id);
  const seen = new Set<number>();
  return sorted.filter((run) => !seen.has(run.id) && !!seen.add(run.id)).slice(0, 20);
}
export function timingValue(runs: Run[], metric: TimingMetric): number | null {
  const values = runs.map((run) => Date.parse(run.updated_at!) - Date.parse(run.run_started_at!)).sort((a, b) => a - b);
  if (!values.length) return null;
  if (metric === "average") return values.reduce((a, b) => a + b, 0) / values.length;
  if (metric === "p95") return values[Math.ceil(values.length * 0.95) - 1]!;
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

/** Hysteresis preserves an episode until the value reaches 90% of the limit. */
export function timingTransition(open: boolean, minutes: number | null, sample: number, value: number | null): boolean {
  if (minutes === null || sample < 20 || value === null) return false;
  return open ? value > minutes * 60_000 * 0.9 : value > minutes * 60_000;
}

import type { JobRecord } from "./ci-jobs-types";
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2 : null;
};
export function timingEvidence(current: Run[], previous: Run[], jobs: JobRecord[]) {
  const sample = (runs: Run[]) => {
    const attempts = new Set(runs.map((r) => `${r.id}:${r.run_attempt ?? 1}`));
    const matched = jobs.filter((job) => attempts.has(`${job.runId}:${job.attempt}`) && !job.carried && job.startedAt && job.completedAt && Date.parse(job.completedAt) >= Date.parse(job.startedAt));
    const groups = new Map<string, number[]>(), waits: number[] = [];
    for (const job of matched) {
      const times = groups.get(job.jobName) ?? [];
      times.push(Date.parse(job.completedAt!) - Date.parse(job.startedAt!)); groups.set(job.jobName, times);
      const wait = Date.parse(job.startedAt!) - Date.parse(job.createdAt); if (wait >= 0) waits.push(wait);
    }
    return { groups, wait: median(waits), coverage: new Set(matched.map((job) => `${job.runId}:${job.attempt}`)).size };
  };
  const now = sample(current), before = sample(previous);
  const growth = [...now.groups].flatMap(([name, durations]) => {
    const old = before.groups.get(name), after = median(durations), prior = old ? median(old) : null;
    return after !== null && prior !== null && after > prior ? [{ name, before: prior, after, change: after - prior }] : [];
  }).sort((a, b) => b.change - a.change || a.name.localeCompare(b.name)).slice(0, 3);
  return { growth, currentWait: now.wait, previousWait: before.wait, currentCoverage: now.coverage, previousCoverage: before.coverage };
}
