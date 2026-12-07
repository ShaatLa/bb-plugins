import { isAvoidablePlace, type AuditEvent, type Lease, type PlacementTime } from "./contract.js";

const runId = (leaseId: string, useId?: string) => useId ?? leaseId;
type Boundary = { at: number; start: boolean; event: AuditEvent };

/** Measure lease occupancy once even when several runs share the same slot. */
export function placementTime(events: AuditEvent[], leases: Lease[], since: number, until: number, now: number, projectId?: string): PlacementTime {
  const endOfWindow = Math.min(until, now);
  const completed = new Map<string, number>();
  for (const event of events) {
    if (event.type === "place-end" && event.leaseId) {
      completed.set(runId(event.leaseId, event.useId), event.at);
    }
  }

  const live = new Set(leases.filter(lease => lease.pool === "heavy").flatMap(lease => [
    ...(lease.autoRelease ? [] : [lease.id]),
    ...(lease.uses ?? []).map(use => use.id),
  ]));
  const schedules = new Map<string, Boundary[]>();
  let measuredIntervals = 0, unmeasuredStarts = 0;
  const unknown = { slotMs: 0, unmeasuredStarts: 0 };
  // With a filter, a run counts for its project or for `unknown`; other projects' runs only take their share of a lease.
  const own = (event: AuditEvent) => projectId === undefined || event.projectId === projectId;
  for (const event of events) {
    if (event.type !== "place" || !event.leaseId || !event.hostId || !event.placeReason || event.at >= endOfWindow) continue;
    const id = runId(event.leaseId, event.useId);
    const end = completed.get(id) ?? (live.has(id) ? now : undefined);
    if (!event.timed || end === undefined) {
      if (event.at >= since || live.has(id)) {
        if (own(event)) unmeasuredStarts++;
        else if (event.projectId === undefined) unknown.unmeasuredStarts++;
      }
      continue;
    }
    const start = Math.max(since, event.at);
    const stop = Math.min(endOfWindow, end);
    if (stop <= start) continue;

    const boundaries = schedules.get(event.leaseId) ?? [];
    boundaries.push({ at: start, start: true, event }, { at: stop, start: false, event });
    schedules.set(event.leaseId, boundaries);
    if (own(event)) measuredIntervals++;
  }

  const byHost = new Map<string, number>();
  const avoidableByHost = new Map<string, number>();
  const byThread = new Map<string, PlacementTime["avoidableByThread"][number]>();
  const byPath = new Map<string, PlacementTime["avoidableByPath"][number]>();
  let slotMs = 0, avoidableSlotMs = 0;
  for (const boundaries of schedules.values()) {
    boundaries.sort((a, b) => a.at - b.at || a.event.seq - b.event.seq);
    const active = new Set<AuditEvent>();
    let previous = boundaries[0].at;
    for (const { at, start, event } of boundaries) {
      const elapsed = at - previous;
      if (elapsed > 0 && active.size > 0) {
        const base = Math.floor(elapsed / active.size);
        let remainder = elapsed % active.size;
        for (const run of active) {
          const share = base + (remainder > 0 ? 1 : 0);
          remainder--;
          if (!own(run)) {
            if (run.projectId === undefined) unknown.slotMs += share;
            continue;
          }
          const hostId = run.hostId!;
          byHost.set(hostId, (byHost.get(hostId) ?? 0) + share);
          slotMs += share;
          if (!isAvoidablePlace(run) || !share) continue;
          avoidableSlotMs += share;
          avoidableByHost.set(hostId, (avoidableByHost.get(hostId) ?? 0) + share);

          const threadId = run.threadId ?? null, reason = run.placeReason!;
          const key = JSON.stringify([hostId, threadId, reason]);
          const row = byThread.get(key);
          if (row) row.slotMs += share;
          else byThread.set(key, { hostId, threadId, reason, slotMs: share });
          if (reason === "outside-path") {
            const { trigger = "unknown", pathClass = "unknown" } = run;
            const pathKey = JSON.stringify([hostId, threadId, trigger, pathClass]);
            const pathRow = byPath.get(pathKey);
            if (pathRow) pathRow.slotMs += share;
            else byPath.set(pathKey, { hostId, threadId, trigger, pathClass, slotMs: share });
          }
        }
      }
      if (start) active.add(event);
      else active.delete(event);
      previous = at;
    }
  }
  return {
    slotMs, avoidableSlotMs,
    slotMsByHost: Object.fromEntries(byHost),
    avoidableSlotMsByHost: Object.fromEntries(avoidableByHost),
    avoidableByThread: [...byThread.values()].sort((a, b) => b.slotMs - a.slotMs),
    avoidableByPath: [...byPath.values()].sort((a, b) => b.slotMs - a.slotMs),
    measuredIntervals, unmeasuredStarts,
    ...(projectId === undefined ? {} : { unknownProject: unknown }),
  };
}
