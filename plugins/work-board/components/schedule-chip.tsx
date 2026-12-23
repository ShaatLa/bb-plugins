import type { CardScheduledStart } from "../shared/contract";

/** "Starting", or a problem: "Start refused" or "Start unknown". A launched start shows no chip. */
export function scheduleChipText(start: CardScheduledStart): string | null {
  if (start.state === "refused") return "Start refused";
  if (start.state === "unknown") return "Start unknown";
  return start.state === "launching" ? "Starting" : null;
}

export const scheduleChipTitle = (start: CardScheduledStart) =>
  `${scheduleChipText(start)} · ${start.mode === "spawn_gate" ? "through Spawn Gate" : "by an agent"} · set by ${start.setter}${start.error ? ` · ${start.error}` : ""}`;

/** The card's start on the board and the list; the warning color marks a launch problem. */
export function ScheduleChip({ start }: { start?: CardScheduledStart }) {
  const text = start ? scheduleChipText(start) : null;
  if (!start || !text) return null;
  const problem = start.state === "refused" || start.state === "unknown";
  return <span data-schedule-state={start.state} data-state={problem ? "warning" : undefined} className={`inline-flex max-w-full items-center rounded-full border px-1.5 py-0.5 text-2xs ${problem ? "border-warning/60 text-warning" : "border-border text-muted-foreground"}`} title={scheduleChipTitle(start)}><span className="truncate">{text}</span></span>;
}
