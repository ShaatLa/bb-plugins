import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { heldCodesV2 } from "./selection-values";
import { experimentArm, type ExperimentAssignment } from "./experiment";
import { paceFallback, paceNotice, paceOverride, paceSource } from "./pace";

const operation = z.enum(["start", "dry-run", "dispatch"]);
type Operation = z.infer<typeof operation>;
const projectId = z.string().regex(/^proj_[a-z0-9]+$/);
const reportInput = z.object({
  projectId: projectId.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  events: z.boolean().optional(),
}).strict().refine(({ from, to }) => !from || !to || from <= to, "from must be on or before to");
const projectReport = z.object({
  projectId,
  name: z.string(),
  starts: z.number(),
  dryRuns: z.number(),
  blockedStarts: z.number(),
  experimentArms: z.array(z.object({
    arm: experimentArm, planPartRequested: z.boolean(), starts: z.number(), refusals: z.number(),
  })).optional(),
  refusals: z.array(z.object({ operation, reason: z.string(), count: z.number() })),
});
const refusalEvent = z.object({
  timestamp: z.iso.datetime(),
  projectId,
  operation,
  reason: z.string(),
  parentThreadId: z.string().nullable(),
  card: z.string().nullable(),
  sourceCommit: z.string().nullable(),
  stderr: z.string().nullable(),
});
const paceEventFields = {
  timestamp: z.iso.datetime(), projectId,
  parentThreadId: z.string().nullable(), card: z.string().nullable(), sourceCommit: z.string().nullable(),
};
const fallbackEvent = paceFallback.extend(paceEventFields);
const noticeEvent = paceNotice.extend({ ...paceEventFields, childThreadId: z.string() });
const overrideEvent = paceOverride.extend(paceEventFields);
const paceReadingEvent = z.object({ ...paceEventFields, providers: z.array(paceSource) });
const experimentEvent = z.object({
  timestamp: z.iso.datetime(), projectId, arm: experimentArm, card: z.string(),
  planPartRequested: z.boolean(), reason: z.string(), childThreadId: z.string().nullable(),
  // Only events of staffed launches carry these; direct and older events keep their shape.
  launchKind: z.literal("staffed").optional(),
  inlineBriefBytes: z.number().int().min(0).optional(),
});
const roleGrantEvent = z.object({
  timestamp: z.iso.datetime(), reasonCode: z.literal("role_grants_missing"), projectId,
  card: z.string(), role: z.string(), tier: z.string(),
  operation: z.enum(["dry-run", "start"]), sourceCommit: z.string(),
});
const selectionEvent = z.object({
  ...paceEventFields,
  operation: z.enum(["dry-run", "start"]),
  attemptId: z.string().nullable(),
  evidenceAt: z.number(),
  selectionReason: z.string().max(2000).optional(),
  candidates: z.array(z.object({
    providerId: z.string(), modelId: z.string(), hostId: z.string().nullable(), device: z.string().nullable(),
    localReady: z.boolean(), scoreState: z.enum(["known", "unknown"]), score: z.number().nullable(),
    observedAt: z.number().nullable(),
  })),
}).and(z.discriminatedUnion("state", [
  z.object({ state: z.literal("held"), reasonCode: z.union([heldCodesV2, z.literal("provider_not_ready")]), selected: z.null() }),
  z.object({ state: z.literal("selected"), reasonCode: z.enum(["local_ready", "quota_room", "provider_order", "author_fallback", "author_pin"]),
    selected: z.object({ providerId: z.string(), modelId: z.string(), hostId: z.string().nullable(),
      device: z.string().nullable(), reasoningLevel: z.string().nullable().optional() }) }),
]));
type SelectionEventInput = z.infer<typeof selectionEvent> extends infer Event
  ? Event extends { timestamp: string } ? Omit<Event, "timestamp"> : never : never;
const reportOutput = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  coverageStartedAt: z.iso.datetime(),
  projects: z.array(projectReport),
  events: z.array(refusalEvent).optional(),
  experimentEvents: z.array(experimentEvent).optional(),
  fallbacks: z.array(fallbackEvent).optional(),
  paceNotices: z.array(noticeEvent).optional(),
  overrides: z.array(overrideEvent).optional(),
  paceReadings: z.array(paceReadingEvent).optional(),
  roleGrantEvents: z.array(roleGrantEvent).optional(),
  selectionEvents: z.array(selectionEvent).optional(),
});

const reportTag = (projectId?: string) => projectId ? `report:${projectId}` : "report";
export const reportContract = defineRpcContract({
  report: { experimental_description: 'Read activity over inclusive UTC dates. Omit projectId for all projects. Set events to include refusals, provider pace fallbacks, pinned overrides, pace notices missing role grants and candidate selections, e.g. {"projectId":"proj_example","events":true}.', input: reportInput, output: reportOutput, tags: ({ projectId }) => [reportTag(projectId)] },
});

type ProjectReport = z.infer<typeof projectReport>;
type MetricRow = { projectId: string; operation: Operation; reason: string; count: number };
type RefusalEvent = z.infer<typeof refusalEvent>;
type FallbackEvent = z.infer<typeof fallbackEvent>;
type OverrideEvent = z.infer<typeof overrideEvent>;
type MetricDetails = Partial<Pick<RefusalEvent, "parentThreadId" | "card" | "sourceCommit" | "stderr">> & {
  experiment?: ExperimentAssignment;
  childThreadId?: string;
  paceReadings?: z.infer<typeof paceSource>[];
  fallback?: z.infer<typeof paceFallback>;
  paceNotice?: z.infer<typeof paceNotice> & { childThreadId: string };
  override?: z.infer<typeof paceOverride>;
};
type RoleGrantEvent = z.infer<typeof roleGrantEvent>;
export type RecordMetric = (projectId: string, operation: Operation, reason: string, details?: MetricDetails) => void;

export async function createMetrics(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  db.exec(`CREATE TABLE IF NOT EXISTS gate_daily_metrics (
    day TEXT NOT NULL, projectId TEXT NOT NULL, operation TEXT NOT NULL,
    reason TEXT NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (day, projectId, operation, reason)
  );
  CREATE TABLE IF NOT EXISTS gate_refusal_events (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, operation TEXT NOT NULL, reason TEXT NOT NULL,
    parentThreadId TEXT, card TEXT, sourceCommit TEXT, stderr TEXT
  );
  CREATE INDEX IF NOT EXISTS gate_refusal_events_timestamp ON gate_refusal_events(timestamp);
  CREATE TABLE IF NOT EXISTS gate_experiment_events (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, arm TEXT NOT NULL, card TEXT NOT NULL,
    planPartRequested INTEGER NOT NULL, reason TEXT NOT NULL, childThreadId TEXT
  );
  CREATE INDEX IF NOT EXISTS gate_experiment_events_timestamp ON gate_experiment_events(timestamp);
  CREATE TABLE IF NOT EXISTS gate_pace_decisions (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, parentThreadId TEXT, card TEXT, sourceCommit TEXT,
    fromProviderId TEXT NOT NULL, toProviderId TEXT, pace REAL NOT NULL, threshold REAL NOT NULL, overrideReason TEXT,
    CHECK ((toProviderId IS NULL) <> (overrideReason IS NULL))
  );
  CREATE INDEX IF NOT EXISTS gate_pace_decisions_timestamp ON gate_pace_decisions(timestamp);
  CREATE TABLE IF NOT EXISTS gate_pace_notices (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, parentThreadId TEXT, card TEXT, sourceCommit TEXT,
    providerId TEXT NOT NULL, pace REAL NOT NULL, threshold REAL NOT NULL, reasonCode TEXT NOT NULL, childThreadId TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gate_pace_notices_timestamp ON gate_pace_notices(timestamp);
  CREATE TABLE IF NOT EXISTS gate_pace_readings (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, parentThreadId TEXT, card TEXT, sourceCommit TEXT,
    providers TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gate_pace_readings_timestamp ON gate_pace_readings(timestamp);
  CREATE TABLE IF NOT EXISTS gate_role_grant_events (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, card TEXT NOT NULL, role TEXT NOT NULL,
    tier TEXT NOT NULL, operation TEXT NOT NULL, sourceCommit TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gate_role_grant_events_timestamp ON gate_role_grant_events(timestamp);
  CREATE TABLE IF NOT EXISTS gate_selection_events (
    timestamp TEXT NOT NULL, projectId TEXT NOT NULL, value TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gate_selection_events_timestamp ON gate_selection_events(timestamp);`);
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS gate_experiment_daily (
      day TEXT NOT NULL, projectId TEXT NOT NULL, arm TEXT NOT NULL,
      planPartRequested INTEGER NOT NULL, starts INTEGER NOT NULL, refusals INTEGER NOT NULL,
      PRIMARY KEY (day, projectId, arm, planPartRequested)
    );
    CREATE TABLE IF NOT EXISTS gate_metrics_migrations (name TEXT PRIMARY KEY);`);
    if (db.prepare("SELECT 1 FROM gate_metrics_migrations WHERE name = ?").get("experiment-daily-v1")) return;
    db.exec(`INSERT INTO gate_experiment_daily
      SELECT substr(timestamp, 1, 10), projectId, arm, planPartRequested,
        sum(reason = 'success'), sum(reason <> 'success')
      FROM gate_experiment_events GROUP BY 1, 2, 3, 4;
    CREATE TRIGGER gate_experiment_daily_insert AFTER INSERT ON gate_experiment_events BEGIN
      INSERT INTO gate_experiment_daily VALUES (
        substr(NEW.timestamp, 1, 10), NEW.projectId, NEW.arm, NEW.planPartRequested,
        NEW.reason = 'success', NEW.reason <> 'success'
      ) ON CONFLICT(day, projectId, arm, planPartRequested) DO UPDATE SET
        starts = starts + excluded.starts, refusals = refusals + excluded.refusals;
    END;
    INSERT INTO gate_metrics_migrations VALUES ('experiment-daily-v1');`);
  })();
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM gate_metrics_migrations WHERE name = ?").get("experiment-staffed-v1")) return;
    const columns = new Set(db.prepare<[], { name: string }>("PRAGMA table_info(gate_experiment_events)").all().map(column => column.name));
    if (!columns.has("launchKind")) db.exec("ALTER TABLE gate_experiment_events ADD COLUMN launchKind TEXT");
    if (!columns.has("inlineBriefBytes")) db.exec("ALTER TABLE gate_experiment_events ADD COLUMN inlineBriefBytes INTEGER");
    db.exec("INSERT INTO gate_metrics_migrations VALUES ('experiment-staffed-v1')");
  })();
  // One row per staffed attempt: the group, fixed before dispatch, and the one-time event key.
  // Not a raw event table, so retention keeps it for as long as the attempt can be replayed.
  db.exec(`CREATE TABLE IF NOT EXISTS gate_staffed_experiment_v1 (
    attempt_key TEXT PRIMARY KEY, projectId TEXT NOT NULL, arm TEXT NOT NULL, card TEXT NOT NULL,
    planPartRequested INTEGER NOT NULL, inlineBriefBytes INTEGER, recordedAt TEXT
  );`);
  const key = "metrics-coverage-start";
  let coverageStartedAt = await bb.storage.kv.get<string>(key);
  if (!coverageStartedAt) {
    coverageStartedAt = new Date().toISOString();
    await bb.storage.kv.set(key, coverageStartedAt);
  }
  const increment = db.prepare(`INSERT INTO gate_daily_metrics VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(day, projectId, operation, reason) DO UPDATE SET count = count + 1`);
  const totals = db.prepare<[string, string, string | null, string | null], MetricRow>(`
    SELECT projectId, operation, reason, sum(count) AS count
    FROM gate_daily_metrics WHERE day BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    GROUP BY projectId, operation, reason ORDER BY projectId, operation, reason`);
  const insertEvent = db.prepare(`INSERT INTO gate_refusal_events
    (timestamp, projectId, operation, reason, parentThreadId, card, sourceCommit, stderr)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const refusalEvents = db.prepare<[string, string, string | null, string | null], RefusalEvent>(`
    SELECT timestamp, projectId, operation, reason, parentThreadId, card, sourceCommit, stderr
    FROM gate_refusal_events WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertExperiment = db.prepare(`INSERT INTO gate_experiment_events
    (timestamp, projectId, arm, card, planPartRequested, reason, childThreadId, launchKind, inlineBriefBytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertStaffed = db.prepare("INSERT OR IGNORE INTO gate_staffed_experiment_v1 VALUES (?, ?, ?, ?, ?, ?, NULL)");
  const staffedRow = db.prepare<[string], { projectId: string; arm: ExperimentAssignment["arm"]; card: string;
    planPartRequested: number; inlineBriefBytes: number | null; recordedAt: string | null }>(`
    SELECT projectId, arm, card, planPartRequested, inlineBriefBytes, recordedAt
    FROM gate_staffed_experiment_v1 WHERE attempt_key = ?`);
  const markStaffed = db.prepare("UPDATE gate_staffed_experiment_v1 SET recordedAt = ? WHERE attempt_key = ? AND recordedAt IS NULL");
  type ExperimentRange = [string, string, string | null, string | null];
  type ExperimentEvent = z.infer<typeof experimentEvent>;
  type ExperimentTotal = Omit<NonNullable<ProjectReport["experimentArms"]>[number], "planPartRequested">
    & { projectId: string; planPartRequested: number };
  const experimentTotals = db.prepare<ExperimentRange, ExperimentTotal>(`
    SELECT projectId, arm, planPartRequested, sum(starts) AS starts, sum(refusals) AS refusals
    FROM gate_experiment_daily WHERE day BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    GROUP BY projectId, arm, planPartRequested ORDER BY projectId, arm, planPartRequested`);
  const experimentEvents = db.prepare<ExperimentRange, Omit<ExperimentEvent, "planPartRequested" | "launchKind" | "inlineBriefBytes">
    & { planPartRequested: number; launchKind: "staffed" | null; inlineBriefBytes: number | null }>(`
    SELECT timestamp, projectId, arm, card, planPartRequested, reason, childThreadId, launchKind, inlineBriefBytes
    FROM gate_experiment_events WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertDecision = db.prepare(`INSERT INTO gate_pace_decisions
    (timestamp, projectId, parentThreadId, card, sourceCommit, fromProviderId, toProviderId, pace, threshold, overrideReason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const fallbackEvents = db.prepare<[string, string, string | null, string | null], FallbackEvent>(`
    SELECT timestamp, projectId, parentThreadId, card, sourceCommit, fromProviderId, toProviderId, pace, threshold
    FROM gate_pace_decisions WHERE toProviderId IS NOT NULL AND timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const overrideEvents = db.prepare<[string, string, string | null, string | null], OverrideEvent>(`
    SELECT timestamp, projectId, parentThreadId, card, sourceCommit, fromProviderId AS providerId, pace, threshold, overrideReason AS reason
    FROM gate_pace_decisions WHERE overrideReason IS NOT NULL AND timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertNotice = db.prepare(`INSERT INTO gate_pace_notices
    (timestamp, projectId, parentThreadId, card, sourceCommit, providerId, pace, threshold, reasonCode, childThreadId)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const noticeEvents = db.prepare<[string, string, string | null, string | null], z.infer<typeof noticeEvent>>(`
    SELECT timestamp, projectId, parentThreadId, card, sourceCommit, providerId, pace, threshold, reasonCode, childThreadId
    FROM gate_pace_notices WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertReadings = db.prepare(`INSERT INTO gate_pace_readings
    (timestamp, projectId, parentThreadId, card, sourceCommit, providers) VALUES (?, ?, ?, ?, ?, ?)`);
  const readingEvents = db.prepare<[string, string, string | null, string | null],
    Omit<z.infer<typeof paceReadingEvent>, "providers"> & { providers: string }>(`
    SELECT timestamp, projectId, parentThreadId, card, sourceCommit, providers
    FROM gate_pace_readings WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertRoleGrantEvent = db.prepare(`INSERT INTO gate_role_grant_events
    (timestamp, projectId, card, role, tier, operation, sourceCommit) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const selectRoleGrantEvents = db.prepare<[string, string, string | null, string | null], RoleGrantEvent>(`
    SELECT timestamp, 'role_grants_missing' AS reasonCode, projectId, card, role, tier, operation, sourceCommit
    FROM gate_role_grant_events WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  const insertSelection = db.prepare("INSERT INTO gate_selection_events VALUES (?, ?, ?)");
  const selectSelections = db.prepare<[string, string, string | null, string | null], { value: string }>(`
    SELECT value FROM gate_selection_events WHERE timestamp BETWEEN ? AND ? AND (? IS NULL OR projectId = ?)
    ORDER BY timestamp DESC, rowid DESC`);
  function recordSelection(input: SelectionEventInput) {
    try {
      const row = selectionEvent.parse({ ...input, timestamp: new Date().toISOString() });
      insertSelection.run(row.timestamp, row.projectId, JSON.stringify(row));
      bb.rpc.experimental_invalidate([reportTag(row.projectId), reportTag()]);
    } catch { bb.log.warn("Could not record a candidate selection event"); }
  }
  const recordMetric = db.transaction((projectId: string, operation: Operation, reason: string, {
    parentThreadId = null, card = null, sourceCommit = null, stderr = null,
    fallback, override, paceNotice, paceReadings, experiment, childThreadId,
  }: MetricDetails) => {
    const timestamp = new Date().toISOString();
    increment.run(timestamp.slice(0, 10), projectId, operation, reason);
    if (experiment && operation === "start") {
      insertExperiment.run(timestamp, projectId, experiment.arm, experiment.card, Number(experiment.planPartRequested), reason, childThreadId ?? null, null, null);
    }
    if (reason !== "success") insertEvent.run(timestamp, projectId, operation, reason, parentThreadId, card, sourceCommit, stderr);
    if (reason === "success" && operation === "start") {
      if (paceReadings?.length) insertReadings.run(timestamp, projectId, parentThreadId, card, sourceCommit, JSON.stringify(paceReadings));
      if (fallback) insertDecision.run(timestamp, projectId, parentThreadId, card, sourceCommit,
        fallback.fromProviderId, fallback.toProviderId, fallback.pace, fallback.threshold, null);
      if (paceNotice) insertNotice.run(timestamp, projectId, parentThreadId, card, sourceCommit,
        paceNotice.providerId, paceNotice.pace, paceNotice.threshold, paceNotice.reasonCode, paceNotice.childThreadId);
      if (override) insertDecision.run(timestamp, projectId, parentThreadId, card, sourceCommit,
        override.providerId, null, override.pace, override.threshold, override.reason);
    }
  });

  const record: RecordMetric = (projectId, operation, reason, details = {}) => {
    try {
      recordMetric(projectId, operation, reason, details);
    } catch {
      bb.log.warn("Could not record a gate metric");
      return;
    }
    bb.rpc.experimental_invalidate([reportTag(projectId), reportTag()]);
  };
  /** Fixes the group of a staffed attempt before it is sent. A replay never changes it. */
  const assignStaffedExperiment = (attemptKey: string, projectId: string, { arm, card, planPartRequested }: ExperimentAssignment, inlineBriefBytes?: number) => {
    try {
      insertStaffed.run(attemptKey, projectId, arm, card, Number(planPartRequested), arm === "B" ? inlineBriefBytes ?? 0 : null);
    } catch { bb.log.warn("Could not save a staffed experiment assignment"); }
  };
  // The key update and the event insert share one transaction, so the daily total moves with them.
  const recordStaffed = db.transaction((attemptKey: string, reason: string, childThreadId: string | null, at?: string | null) => {
    const row = staffedRow.get(attemptKey);
    if (!row || row.recordedAt !== null) return undefined;
    const timestamp = at && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
    if (markStaffed.run(timestamp, attemptKey).changes !== 1) return undefined;
    insertExperiment.run(timestamp, row.projectId, row.arm, row.card, row.planPartRequested, reason, childThreadId, "staffed", row.inlineBriefBytes);
    return row.projectId;
  });
  const settleStaffed = (attemptKey: string, reason: string, childThreadId: string | null, at?: string | null) => {
    try {
      const projectId = recordStaffed(attemptKey, reason, childThreadId, at);
      if (projectId) bb.rpc.experimental_invalidate([reportTag(projectId), reportTag()]);
    } catch { bb.log.warn("Could not record a staffed experiment event"); }
  };
  /** The one success event of a staffed attempt, written when its child is confirmed. */
  const recordStaffedSuccess = (attemptKey: string, childThreadId: string, at?: string | null) =>
    settleStaffed(attemptKey, "success", childThreadId, at);
  /** A confirmed final refusal of an assigned staffed attempt. */
  const recordStaffedRefusal = (attemptKey: string, reason: string) => settleStaffed(attemptKey, reason, null);
  const recordRoleGrantEvent = ({ projectId, card, role, tier, operation, sourceCommit }: Omit<RoleGrantEvent, "timestamp" | "reasonCode">) => {
    try {
      insertRoleGrantEvent.run(new Date().toISOString(), projectId, card, role, tier, operation, sourceCommit);
      bb.rpc.experimental_invalidate([reportTag(projectId), reportTag()]);
    } catch {
      bb.log.warn("Could not record a missing role grants event");
    }
  };
  const report = async (raw: z.input<typeof reportInput>) => {
    const { projectId, from: requestedFrom, to = new Date().toISOString().slice(0, 10), events } = reportInput.parse(raw);
    const from = requestedFrom ?? new Date(Date.parse(to) - 6 * 86_400_000).toISOString().slice(0, 10);
    if (from > to) throw new Error("from must be on or before to");
    const projects = new Map<string, ProjectReport>();
    const addProject = (projectId: string, name: string): ProjectReport => {
      const row = { projectId, name, starts: 0, dryRuns: 0, blockedStarts: 0, refusals: [] };
      projects.set(projectId, row);
      return row;
    };
    for (const project of await bb.sdk.projects.list()) {
      if (!projectId || project.id === projectId) addProject(project.id, project.name);
    }
    for (const row of totals.all(from, to, projectId ?? null, projectId ?? null)) {
      const project = projects.get(row.projectId) ?? addProject(row.projectId, row.projectId);
      if (row.reason === "success" && row.operation === "start") project.starts += row.count;
      else if (row.reason === "success" && row.operation === "dry-run") project.dryRuns += row.count;
      else {
        if (row.operation === "dispatch") project.blockedStarts += row.count;
        project.refusals.push({ operation: row.operation, reason: row.reason, count: row.count });
      }
    }
    if (projectId && !projects.has(projectId)) throw new Error("Unknown project or no retained report data in this window");
    const eventRange = [`${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`, projectId ?? null, projectId ?? null] as const;
    for (const { projectId: experimentProject, planPartRequested, ...totals } of experimentTotals.all(from, to, projectId ?? null, projectId ?? null)) {
      const project = projects.get(experimentProject) ?? addProject(experimentProject, experimentProject);
      (project.experimentArms ??= []).push({ ...totals, planPartRequested: Boolean(planPartRequested) });
    }
    const armEvents = events ? experimentEvents.all(...eventRange).map(({ planPartRequested, launchKind, inlineBriefBytes, ...event }) =>
      ({ ...event, planPartRequested: Boolean(planPartRequested),
        ...(launchKind ? { launchKind, ...(inlineBriefBytes !== null ? { inlineBriefBytes } : {}) } : {}) })) : [];
    const fallbacks = events ? fallbackEvents.all(...eventRange) : [];
    const paceNotices = events ? noticeEvents.all(...eventRange) : [];
    const overrides = events ? overrideEvents.all(...eventRange) : [];
    const paceReadings = events ? readingEvents.all(...eventRange).map(({ providers, ...event }) =>
      paceReadingEvent.parse({ ...event, providers: JSON.parse(providers) })) : [];
    const roleGrantEvents = events ? selectRoleGrantEvents.all(...eventRange) : [];
    const selectionEvents = events ? selectSelections.all(...eventRange)
      .map(row => selectionEvent.parse(JSON.parse(row.value))) : [];
    return {
      from, to, coverageStartedAt, projects: [...projects.values()],
      ...(events ? { events: refusalEvents.all(...eventRange) } : {}),
      ...(armEvents.length ? { experimentEvents: armEvents } : {}),
      ...(fallbacks.length ? { fallbacks } : {}),
      ...(paceNotices.length ? { paceNotices } : {}),
      ...(overrides.length ? { overrides } : {}),
      ...(paceReadings.length ? { paceReadings } : {}),
      ...(roleGrantEvents.length ? { roleGrantEvents } : {}),
      ...(selectionEvents.length ? { selectionEvents } : {}),
    };
  };
  const invalidateReports = (projects: Set<string>) => {
    if (projects.size) bb.rpc.experimental_invalidate([reportTag(), ...[...projects].map(reportTag)]);
  };
  return { record, recordRoleGrantEvent, recordSelection, assignStaffedExperiment, recordStaffedSuccess, recordStaffedRefusal, report, invalidateReports };
}
