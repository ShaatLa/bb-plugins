import type { TimingMetric } from "./ci-timing-limit";

export const timingMetricLabel = (metric: TimingMetric) => metric === "p95" ? "P95" : metric === "average" ? "Average" : "Median";
export function elapsed(ms: number | null) {
  if (ms === null) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
export function timingDate(value: string) {
  const date = new Date(value);
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })}`;
}
