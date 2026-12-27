import { isSetupError, PLACE_REASONS, SETUP_STEPS, USE_ID, type AuditEvent, type ExplainAttempt, type ExplainIssue, type ExplainReport, type PlacementBrief, type PlacementSummary, type PlacementTime } from "./contract.js";

/** Attempts one explain answer shows: a run has its original and one retry, so more means a damaged journal. */
const MAX_ATTEMPTS = 4;
const HOST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const OUTCOME = /^(exit:\d{1,3}|cancelled|setup-failed|docker-clock)$/;

/** The value every record that has one agrees on, when it passes the check; undefined when unknown or disputed. */
function agreed<K extends keyof AuditEvent>(records: AuditEvent[], key: K, valid: (value: NonNullable<AuditEvent[K]>) => boolean): NonNullable<AuditEvent[K]> | undefined {
  const values = new Set(records.flatMap(record => record[key] === undefined ? [] : [record[key] as NonNullable<AuditEvent[K]>]));
  const [value] = values;
  return values.size === 1 && valid(value) ? value : undefined;
}

/**
 * Joins the `place` and `place-end` records of one use, the use it replaced and the uses that replaced it.
 * Records are linked only by an exact `useId` or `retryOf`, never by lease, command, thread or time. Pass every retained
 * record without identical copies; no attempts in the answer means nothing was found.
 */
export function explainUse(events: AuditEvent[], useId: string, { now, from }: { now: number; from?: number }): ExplainReport {
  const records = new Map<string, { starts: AuditEvent[]; ends: AuditEvent[] }>();
  const retries: string[] = [];
  for (const event of events) {
    if ((event.type !== "place" && event.type !== "place-end") || typeof event.useId !== "string" || !USE_ID.test(event.useId)) continue;
    let own = records.get(event.useId);
    if (!own) records.set(event.useId, own = { starts: [], ends: [] });
    (event.type === "place" ? own.starts : own.ends).push(event);
    if (event.type === "place" && event.retryOf === useId && event.useId !== useId) retries.push(event.useId);
  }
  const originals = (records.get(useId)?.starts ?? []).flatMap(e => typeof e.retryOf === "string" && USE_ID.test(e.retryOf) ? [e.retryOf] : []);
  const start = (id: string) => Math.min(...(records.get(id)?.starts ?? []).map(e => e.at));
  // The asked use and its original are kept first when the list is cut.
  const linked = [...new Set([useId, ...originals, ...retries.sort((a, b) => start(a) - start(b))])].filter(id => records.has(id));
  const attempts = linked.slice(0, MAX_ATTEMPTS).map((id): ExplainAttempt => {
    const { starts, ends } = records.get(id)!;
    const all = [...starts, ...ends];
    const host = agreed(all, "hostId", value => HOST_ID.test(value));
    const placement = agreed(starts, "placement", value => value === "local" || value === "remote");
    const reason = agreed(starts, "placeReason", value => PLACE_REASONS.includes(value));
    const at = agreed(starts, "at", Number.isSafeInteger);
    const end = agreed(ends, "at", Number.isSafeInteger);
    const retryOf = agreed(starts, "retryOf", value => USE_ID.test(value));
    // A start and an end that name different machines contradict each other.
    const otherHost = new Set(all.flatMap(e => e.hostId ?? [])).size > 1;
    // A disputed ending says nothing about how the run ended.
    const ending = ends.length === 1 && !otherHost ? ends : [];
    const outcome = agreed(ending, "outcome", value => OUTCOME.test(value));
    const setupStep = agreed(ending, "setupStep", value => SETUP_STEPS.includes(value));
    const setupError = agreed(ending, "setupError", isSetupError);
    const issues: ExplainIssue[] = [
      ...(starts.length ? [] : ["missing-start" as const]),
      ...(ends.length ? [] : ["no-end" as const]),
      ...(ending.length && !outcome ? ["no-outcome" as const] : []),
      ...(starts.length > 1 || ends.length > 1 || otherHost ? ["conflict" as const] : []),
      ...(starts.some(e => typeof e.retryOf === "string" && !records.has(e.retryOf)) ? ["missing-original" as const] : []),
    ];
    return { useId: id, ...(host ? { host } : {}), ...(placement ? { placement } : {}), ...(reason ? { reason } : {}),
      ...(at !== undefined ? { start: at } : {}), ...(end !== undefined ? { end } : {}), outcome: outcome ?? "unknown",
      ...(setupStep ? { setupStep } : {}), ...(setupError ? { setupError } : {}), ...(retryOf ? { retryOf } : {}), ...(issues.length ? { issues } : {}) };
  });
  const time = (attempt: ExplainAttempt) => attempt.start ?? attempt.end ?? Number.MAX_SAFE_INTEGER;
  attempts.sort((a, b) => time(a) - time(b) || Number(a.useId.slice(4)) - Number(b.useId.slice(4)));
  return { useId, attempts, ...(linked.length > MAX_ATTEMPTS ? { total: linked.length, truncated: true as const } : {}),
    searched: { ...(from !== undefined ? { from } : {}), to: now } };
}

/** The short per-machine view of one `placement` report: the same counts and slot time, without session and path lists. */
export function placementBrief(summary: PlacementSummary, time: PlacementTime, localHostId: string): PlacementBrief {
  // A machine can hold slot time in the window for a run counted before it, or one a retry replaced.
  const ids = new Set([...Object.keys(summary.hosts), ...Object.keys(time.slotMsByHost)]);
  const hosts = Object.fromEntries([...ids].map(id => [id, { runs: summary.hosts[id] ?? 0, slotMs: time.slotMsByHost[id] ?? 0, avoidableSlotMs: time.avoidableSlotMsByHost[id] ?? 0 }]));
  const runs = summary.hosts[localHostId] ?? 0;
  const avoidable = summary.avoidableByHost ? summary.avoidableByHost[localHostId] ?? 0 : undefined;
  const local: PlacementBrief["local"] = avoidable === undefined ? { runs, share: null, why: "not-measured" }
    : runs === 0 ? { avoidable, runs, share: null, why: "no-local-runs" }
    : { avoidable, runs, share: avoidable / runs };
  return { since: summary.since, until: summary.until, ...(summary.project ? { project: summary.project.id } : {}), localHostId, total: summary.total,
    hosts, local, measuredIntervals: time.measuredIntervals, unmeasuredStarts: time.unmeasuredStarts,
    ...(summary.project ? { unknownProject: summary.project.unknown } : {}) };
}
