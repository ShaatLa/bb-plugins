import { dodEnabled } from "../dod/setting";
import { TRIAGE_KEY, setTriageEnabled, triageEnabled } from "../triage/store";
import { dodService } from "../dod/service";
import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { planGatedStatuses } from "../shared/workflow-policy";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import { gitSyncService } from "../git-sync/service";
import { createGitSyncStore } from "../git-sync/store";
import { STALE_GIT_CONFIG, gitSyncConfigSchema, overlapEnabled } from "../shared/git-sync";
import { readOracleSettings, uiOracleEnabled } from "../attention/oracle-settings";
import { ORACLE_CONFIG_KEYS } from "../shared/oracle";
import { pauseMode, setPauseMode } from "../pause/store";
import { notifyQueueChanged, queueMode } from "../queue/store";
import { AUTO_DISPATCH_KEY, QUEUE_DISPATCH_MODE_KEY, autoDispatchSetting, freedSlotMode, queueDispatchMode, setAutoDispatch, setFreedSlotMode, setQueueDispatchMode } from "../queue/auto-settings";
import { wakeReturns } from "../queue/auto-dispatch";
import { REMINDER_INTERVAL_KEY, REMINDER_KEYS, REMINDER_REPEAT_KEY, reminderSettings, setReminderInterval, setReminderRepeat } from "../queue/reminder-settings";
import { startArgsSetting, DEFAULT_START_ARGS } from "../schedule/service";
import { splitArgs } from "../schedule/when";
import { kindState } from "../attention/modes";
import { WNS_MODE_KEY, setWnsMode, wnsMode } from "../working-not-started/settings";
import { EXECUTOR_HOLDER_ROLES, executorHolderRoles, setExecutorHolderRoles } from "./executor-holder-roles";
import { refreshIterationQuestionCopy } from "../plans/iteration-question-copy";
import { dispatchOracle, type OracleSnapshot } from "../structured/oracle";
import { getAutoLimit, getLimit } from "../active-limit/store";
import { AUTO_LIMIT_KEYS, FREED_SLOT_MODE_KEY } from "../shared/active-limit";
import { SESSION_ROLES_KEY } from "../shared/session-roles";
import { sessionRoleCatalog } from "../session-roles/catalog";
import { replaceCatalog } from "../session-roles/service";
import { PR_EVENT_KEYS, prEventSettings, setPrEventSetting } from "../git-sync/events";
import { REPORT_KEYS, reportEnabled, setReportEnabled, reportRoute, reportTypes, setReportRoute, reportDeliveryMode, setReportDeliveryMode, reportGuidance, setReportGuidance, reportAppearance, setReportAppearance, type ReportSettingKey } from "./report-notifications";
import { archiveSettingSchema, maxPlanIterationsSchema, ownerLanguageSchema, autoArchiveAfterDaysSchema, planExemptionPolicySchema, planningSchema, leadIdleMinutesSchema, maxAgentCommentKbSchema } from "../shared/project-settings";
import { isRetiredProjectConfigKey } from "../shared/retired-config";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { STATUS_FLAG_PREFIX, isManagerSetting, managerSettingRefusal, openToAgents, writeManagerSetting } from "./manager-settings";

// Per-project settings addressable one key at a time; Git settings carry a "git." prefix.
const PROJECT_KEYS = {
  autoArchiveAfterDays: autoArchiveAfterDaysSchema,
  leadIdleNotices: archiveSettingSchema,
  leadIdleMinutes: z.coerce.number().pipe(leadIdleMinutesSchema),
  // Not coerced: true or a blank value is a mistake, not 1 or 0.
  maxAgentCommentKb: z.string().regex(/^\d+$/, "Use a whole number of KB").transform(Number).pipe(maxAgentCommentKbSchema),
  archiveThreadsOnClose: archiveSettingSchema,
  archiveReviewerOnApproval: archiveSettingSchema,
  steerReviewerVerdicts: archiveSettingSchema,
  strictPlanning: archiveSettingSchema,
  planFreeze: archiveSettingSchema,
  maxPlanIterations: maxPlanIterationsSchema,
  ownerLanguage: ownerLanguageSchema,
  planning: planningSchema,
  planExemptionPolicy: planExemptionPolicySchema,
} as const;
type ProjectKey = keyof typeof PROJECT_KEYS;
const GIT_KEYS = Object.keys(gitSyncConfigSchema.shape) as (keyof z.infer<typeof gitSyncConfigSchema>)[];
// Keys read from their own stores rather than the project row; the closed ones among them take a manager authorization (manager-settings.ts).
const ATTENTION_KEYS = ["attentionMode", "manager", "autoPause", "queueMode"];
// Each Oracle's binding and mode; the project follows the thread.
const ORACLE_KEYS: string[] = [...Object.values(ORACLE_CONFIG_KEYS.decision), ...Object.values(ORACLE_CONFIG_KEYS.ui)];
// The builder arguments Start now and automatic dispatch launch Spawn Gate with, `{key}` replaced by the card key.
const START_ARGS_KEY = "scheduledStartArgs";
// The project's limit on active cards (null is Off) and the revision a write is checked against.
const ACTIVE_LIMIT_KEY = "activeCardLimit";
export const PROJECT_CONFIG_KEYS = [...Object.keys(PROJECT_KEYS), ...Object.keys(REPORT_KEYS), "reportTypes", "reportDeliveryModes", "reportWhen", "reportAction", "reportIcon", "reportColor", "dodEnabled", TRIAGE_KEY, ...ATTENTION_KEYS, QUEUE_DISPATCH_MODE_KEY, AUTO_DISPATCH_KEY, FREED_SLOT_MODE_KEY, "sessionRoleInstructions", START_ARGS_KEY, ...REMINDER_KEYS, WNS_MODE_KEY, EXECUTOR_HOLDER_ROLES, ...Object.keys(PR_EVENT_KEYS), SESSION_ROLES_KEY, `${SESSION_ROLES_KEY}Revision`, ACTIVE_LIMIT_KEY, `${ACTIVE_LIMIT_KEY}Revision`, ...Object.keys(AUTO_LIMIT_KEYS), ...ORACLE_KEYS, ...GIT_KEYS.map((key) => `git.${key}`)];

/** JSON with object keys sorted, so two values compare equal regardless of key order; array order is kept. */
const structural = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) =>
  entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1))) : entry);

function requireKey(key: string) {
  if (!PROJECT_CONFIG_KEYS.includes(key) && !key.startsWith("reportTypes.") && !key.startsWith("reportDeliveryModes.") && !key.startsWith("reportWhen.") && !key.startsWith("reportAction.") && !key.startsWith("reportIcon.") && !key.startsWith("reportColor.") && !key.startsWith(STATUS_FLAG_PREFIX)) throw new Error(`Unknown setting ${key}; known: ${PROJECT_CONFIG_KEYS.join(", ")}`);
}

export function projectConfigHandlers(bb: BbPluginApi, store: TasksApiStore) {
  const requireProject = (projectId: string) => {
    const project = store.tasks.getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    return project;
  };
  const values = (projectId: string): Record<string, unknown> => {
    const project = requireProject(projectId);
    const git = createGitSyncStore(bb.storage.database()).config(projectId);
    return {
      ...Object.fromEntries((Object.keys(PROJECT_KEYS) as ProjectKey[]).map((key) => [key, project[key]])),
      ...Object.fromEntries(Object.entries(REPORT_KEYS).map(([key, kind]) => [key, reportEnabled(bb.storage.database(), projectId, kind) ? "on" : "off"])),
      reportTypes: reportTypes(bb.storage.database(), projectId),
      reportDeliveryModes: Object.fromEntries(reportTypes(bb.storage.database(), projectId).map(kind => [kind, reportDeliveryMode(bb.storage.database(), projectId, kind)])),
      reportIcon: Object.fromEntries(reportTypes(bb.storage.database(), projectId).map(kind => [kind, reportAppearance(bb.storage.database(), projectId, kind)?.icon ?? null])),
      reportColor: Object.fromEntries(reportTypes(bb.storage.database(), projectId).map(kind => [kind, reportAppearance(bb.storage.database(), projectId, kind)?.color ?? null])),
      reportWhen: Object.fromEntries(reportTypes(bb.storage.database(), projectId).map(kind => [kind, reportGuidance(bb.storage.database(), projectId, kind, "when")])),
      reportAction: Object.fromEntries(reportTypes(bb.storage.database(), projectId).map(kind => [kind, reportGuidance(bb.storage.database(), projectId, kind, "action")])),
      dodEnabled: dodEnabled(bb.storage.database(), projectId) ? "on" : "off",
      [TRIAGE_KEY]: triageEnabled(bb.storage.database(), projectId) ? "on" : "off",
      ...Object.fromEntries(GIT_KEYS.map((key) => [`git.${key}`, git[key] ?? null])),
      "git.overlapEnabled": overlapEnabled(git),
      attentionMode: kindState(bb.storage.database(), projectId).effective.mode,
      autoPause: pauseMode(bb.storage.database(), projectId),
      queueMode: queueMode(bb.storage.database(), projectId),
      [QUEUE_DISPATCH_MODE_KEY]: queueDispatchMode(bb.storage.database(), projectId),
      [AUTO_DISPATCH_KEY]: autoDispatchSetting(bb.storage.database(), projectId),
      [FREED_SLOT_MODE_KEY]: freedSlotMode(bb.storage.database(), projectId),
      [START_ARGS_KEY]: startArgsSetting(bb.storage.database(), projectId),
      [REMINDER_REPEAT_KEY]: reminderSettings(bb.storage.database(), projectId).repeat,
      [REMINDER_INTERVAL_KEY]: reminderSettings(bb.storage.database(), projectId).intervalMinutes,
      [WNS_MODE_KEY]: wnsMode(bb.storage.database(), projectId),
      [EXECUTOR_HOLDER_ROLES]: executorHolderRoles(bb.storage.database(), projectId),
      [SESSION_ROLES_KEY]: sessionRoleCatalog(bb.storage.database(), projectId).roles,
      [`${SESSION_ROLES_KEY}Revision`]: sessionRoleCatalog(bb.storage.database(), projectId).revision,
      [ACTIVE_LIMIT_KEY]: getLimit(bb.storage.database(), projectId).limit,
      [`${ACTIVE_LIMIT_KEY}Revision`]: getLimit(bb.storage.database(), projectId).revision,
      ...(({ auto, min, max }) => ({ activeCardLimitAuto: auto ? "on" : "off", activeCardLimitMin: min, activeCardLimitMax: max }))(getAutoLimit(bb.storage.database(), projectId)),
      prEvents: prEventSettings(bb.storage.database(), projectId).events,
      ...Object.fromEntries((["decision", "ui"] as const).flatMap((audience) => {
        const { mode, threadId, bbProjectId, sessionType, cardProjectId, tier, reasoning } = readOracleSettings(bb.storage.database(), projectId, audience);
        const keys = ORACLE_CONFIG_KEYS[audience];
        return [[keys.mode, mode], [keys.thread, threadId], [keys.project, bbProjectId], [keys.sessionType, sessionType], [keys.cardProject, cardProjectId], [keys.tier, tier], [keys.reasoning, reasoning]] as [string, unknown][];
      })),
      [ORACLE_CONFIG_KEYS.ui.enabled]: uiOracleEnabled(bb.storage.database(), projectId) ? "on" : "off",
      ...Object.fromEntries((project.statuses?.length ? project.statuses : DEFAULT_TASK_STATUSES).map((status) => [`${STATUS_FLAG_PREFIX}${status.id}`, "requiresApprovedPlan" in status && status.requiresApprovedPlan === true])),
      manager: bb.storage.database().prepare<[string], { manager: string | null }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(projectId)?.manager ?? null,
    };
  };
  return {
    "config.get"({ projectId, key }: { projectId: string; key?: string }) {
      if (isRetiredProjectConfigKey(key)) {
        requireProject(projectId);
        return { projectId, values: { [key!]: null } };
      }
      if (key !== undefined && Object.hasOwn(REPORT_KEYS, key)) {
        requireProject(projectId);
        return { projectId, values: { [key]: reportEnabled(bb.storage.database(), projectId, REPORT_KEYS[key as ReportSettingKey]) ? "on" : "off" } };
      }
      if (key?.startsWith("reportIcon.") || key?.startsWith("reportColor.")) {
        requireProject(projectId);
        const icon = key.startsWith("reportIcon.");
        const appearance = reportAppearance(bb.storage.database(), projectId, key.slice(icon ? 11 : 12));
        return {projectId, values: {[key]: icon ? appearance?.icon ?? null : appearance?.color ?? null}};
      }
      if (key?.startsWith("reportDeliveryModes.")) {
        requireProject(projectId);
        return { projectId, values: { [key]: reportDeliveryMode(bb.storage.database(), projectId, key.slice(20)) } };
      }
      if (key?.startsWith("reportTypes.")) {
        requireProject(projectId);
        return { projectId, values: { [key]: reportRoute(bb.storage.database(), projectId, key.slice(12)) } };
      }
      if (key?.startsWith("reportWhen.") || key?.startsWith("reportAction.")) {
        requireProject(projectId);
        const when = key.startsWith("reportWhen.");
        return {projectId, values: {[key]: reportGuidance(bb.storage.database(), projectId, key.slice(when ? 11 : 13), when ? "when" : "action")}};
      }
      const all = values(projectId);
      const project = requireProject(projectId);
      // Planning shows when it last changed and what it was before.
      const planningHistory = { planningChangedAt: project.planningChangedAt ?? null, planningPrevious: project.planningPrevious ?? null, planGatedStatuses: planGatedStatuses(project) };
      if (key === undefined) return { projectId, values: { ...all, ...planningHistory } };
      requireKey(key);
      if (key.startsWith(STATUS_FLAG_PREFIX) && !(key in all)) throw new Error(`Unknown setting ${key}: status \`${key.slice(STATUS_FLAG_PREFIX.length)}\` is not in this project`);
      if (key === "sessionRoleInstructions") return { projectId, values: { sessionRoleInstructions: project.sessionRoleInstructions ?? null } };
      return { projectId, values: { [key]: all[key] ?? null, ...(key === "planning" ? planningHistory : {}) } };
    },
    async "config.set"({ projectId, key, value, expected, authorization }: { projectId: string; key: string; value?: unknown; expected?: unknown; authorization?: string }, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      if (key === `${SESSION_ROLES_KEY}Revision`) throw new Error(`${key} is read-only; it is the revision ${SESSION_ROLES_KEY} was read at`);
      if (key === `${ACTIVE_LIMIT_KEY}Revision`) throw new Error(`${key} is read-only; it is the revision ${ACTIVE_LIMIT_KEY} was read at`);
      if (key === SESSION_ROLES_KEY) {
        // The manager replaces the catalog with a one-use authorization prepared for exactly this value and the revision it was read at; the owner uses the project settings.
        requireProject(projectId);
        if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) throw new Error(`${SESSION_ROLES_KEY} is written against the revision it was read at: pass expected (CLI: --expected-revision), the ${SESSION_ROLES_KEY}Revision value of config get`);
        const catalog = store.transaction(() => replaceCatalog(bb.storage.database(), { projectId, roles: value, expectedRevision: expected, actor: { kind: "manager", authorization: authorization ?? "" } }));
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: catalog.roles };
      }
      if (key === "dodEnabled") {
        if (context?.experimental_caller?.kind === "plugin") throw new Error("Plugin callers cannot change Definition of done settings");
        if (expected !== undefined) throw new Error("dodEnabled does not accept expected");
        requireProject(projectId);
        const enabled = archiveSettingSchema.parse(value) === "on";
        dodService(bb, store).setting(projectId, enabled, authorization);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: enabled ? "on" : "off" };
      }
      if (key === "oracleProject") throw new Error("oracleProject is read-only; it follows oracleThread");
      if (key === "uiOracleProject") throw new Error("uiOracleProject is read-only; it follows uiOracleThread");
      if (isManagerSetting(key)) {
        if (key === "autoPause" && value === "ab") throw new Error("the A/B trial was ended; choose on or off");
        // The authorization is the authority here, whoever carries it: only the manager's own tool call can prepare one.
        if (authorization !== undefined) return { projectId, key, value: await writeManagerSetting(bb, store, { projectId, key, value, expected, authorization }) };
        if (!openToAgents(key, value)) throw managerSettingRefusal(key);
      }
      if (authorization !== undefined) throw new Error(`authorization applies to ${SESSION_ROLES_KEY}, dodEnabled or a manager-only setting, not ${key}`);
      if (key === "prEventsManager") throw new Error("PR copies to the manager were removed");
      if (key === "reportDeliveryMode") throw new Error("reportDeliveryMode was retired; use reportDeliveryModes.<kind>");
      requireKey(key);
      if (key === QUEUE_DISPATCH_MODE_KEY || key === AUTO_DISPATCH_KEY) {
        if (expected !== undefined) throw new Error(`${key} does not accept expected`);
        requireProject(projectId);
        const stored = key === QUEUE_DISPATCH_MODE_KEY
          ? setQueueDispatchMode(bb.storage.database(), projectId, value)
          : setAutoDispatch(bb.storage.database(), projectId, value);
        publishProjectsChanged(bb, projectId);
        // Switching dispatch on or changing mode refreshes dispatch, waiting lines and queued reminders promptly.
        notifyQueueChanged(projectId);
        return { projectId, key, value: stored };
      }
      if (key === FREED_SLOT_MODE_KEY) {
        if (expected !== undefined) throw new Error(`${key} does not accept expected`);
        requireProject(projectId);
        const db = bb.storage.database();
        const stored = setFreedSlotMode(db, projectId, value);
        publishProjectsChanged(bb, projectId);
        // The order of the line and of the queue changes at once, and so do the waiting lines.
        for (const { task_id } of db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_queue WHERE project_id=?").all(projectId)) publishTasksChanged(bb, task_id, projectId);
        notifyQueueChanged(projectId);
        wakeReturns(bb, store, projectId);
        return { projectId, key, value: stored };
      }
      if (expected !== undefined && !key.startsWith("git.") && key !== SESSION_ROLES_KEY) throw new Error(`expected applies to git.* keys only, not ${key}`);
      if (key === TRIAGE_KEY) {
        requireProject(projectId);
        const stored = archiveSettingSchema.parse(value);
        setTriageEnabled(bb.storage.database(), projectId, stored === "on");
        publishProjectsChanged(bb, projectId);
        // Routes and queue labels act at once; the dispatcher looks again.
        notifyQueueChanged(projectId);
        return { projectId, key, value: stored };
      }
      if (key === "autoPause" && value === "off") {
        requireProject(projectId);
        setPauseMode(bb.storage.database(), projectId, "off");
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: "off" };
      }
      requireProject(projectId);
      if (key === "reportTypes" || key === "reportDeliveryModes" || key === "reportWhen" || key === "reportAction" || key === "reportIcon" || key === "reportColor") throw new Error(`${key} is read-only; set ${key}.<kind>`);
      if (key.startsWith("reportIcon.") || key.startsWith("reportColor.")) {
        const icon = key.startsWith("reportIcon.");
        const stored = setReportAppearance(bb.storage.database(), projectId, key.slice(icon ? 11 : 12), icon ? "icon" : "color", value);
        publishProjectsChanged(bb, projectId);
        return {projectId, key, value: stored};
      }
      if (key.startsWith("reportWhen.") || key.startsWith("reportAction.")) {
        const when = key.startsWith("reportWhen.");
        const stored = setReportGuidance(bb.storage.database(), projectId, key.slice(when ? 11 : 13), when ? "when" : "action", value);
        publishProjectsChanged(bb, projectId);
        return {projectId, key, value: stored};
      }
      if (key.startsWith("reportTypes.") || key.startsWith("reportDeliveryModes.")) {
        const stored = key.startsWith("reportDeliveryModes.") ? setReportDeliveryMode(bb.storage.database(), projectId, key.slice(20), value) : setReportRoute(bb.storage.database(), projectId, key.slice(12), value);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: stored };
      }
      if (key in REPORT_KEYS) {
        const stored = setReportEnabled(bb.storage.database(), projectId, key as ReportSettingKey, value);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: stored };
      }
      if (key === EXECUTOR_HOLDER_ROLES) {
        const roles = setExecutorHolderRoles(bb.storage.database(), projectId, value);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: roles };
      }
      if (key === WNS_MODE_KEY) {
        const mode = setWnsMode(bb.storage.database(), projectId, value);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: mode };
      }
      if (key === REMINDER_REPEAT_KEY || key === REMINDER_INTERVAL_KEY) {
        const db = bb.storage.database();
        const stored = key === REMINDER_REPEAT_KEY ? setReminderRepeat(db, projectId, value) : setReminderInterval(db, projectId, value);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: stored };
      }
      if (key === START_ARGS_KEY) {
        if (value !== null && value !== "" && typeof value !== "string") throw new Error(`${key} is the builder arguments as one text, e.g. ${DEFAULT_START_ARGS}`);
        const text = typeof value === "string" ? value.trim() : "";
        if (text.length > 500) throw new Error(`${key} is at most 500 characters`);
        if (text) splitArgs(text);
        const db = bb.storage.database();
        if (text) db.prepare<[string, string]>("INSERT INTO scheduled_start_settings(project_id,args) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET args=excluded.args").run(projectId, text);
        else db.prepare<[string]>("DELETE FROM scheduled_start_settings WHERE project_id=?").run(projectId);
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: startArgsSetting(db, projectId) };
      }
      if (key in PR_EVENT_KEYS)
        return { projectId, key, value: setPrEventSetting(bb.storage.database(), projectId, key as keyof typeof PR_EVENT_KEYS, value) };
      if (key.startsWith("git.")) {
        const field = key.slice(4);
        const current = createGitSyncStore(bb.storage.database()).config(projectId);
        // Compared with the value `config.get` returns (an absent overlapEnabled is its effective boolean), structurally.
        const stored = field === "overlapEnabled" ? overlapEnabled(current) : (current as Record<string, unknown>)[field] ?? null;
        if (expected !== undefined && structural(stored) !== structural(expected)) throw new Error(STALE_GIT_CONFIG);
        const next = (candidate: unknown) => gitSyncConfigSchema.safeParse({ ...current, [field]: candidate });
        let parsed = next(value);
        // A list setting also takes "a, b" so a shell caller needs no JSON.
        if (!parsed.success && typeof value === "string") parsed = next(value.split(",").map((item) => item.trim()).filter(Boolean));
        if (!parsed.success) throw new Error(`Invalid value for ${key}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
        // The write is refused inside its transaction when the configuration changed since `current` was read.
        const { config } = await gitSyncService(bb, store).handlers.setGitSyncConfig({ projectId, config: parsed.data, ...(expected !== undefined ? { baseConfig: current } : {}) });
        return { projectId, key, value: field === "overlapEnabled" ? overlapEnabled(config) : (config as Record<string, unknown>)[field] ?? null };
      }
      // Most project settings are string enums; "45" parsed as JSON arrives as a number.
      const parsed = PROJECT_KEYS[key as ProjectKey].parse(typeof value === "number" && key !== "leadIdleMinutes" ? String(value) : value);
      const before = key === "strictPlanning" ? requireProject(projectId).strictPlanning : undefined;
      const oracleSnapshots: OracleSnapshot[] = [];
      const { project, questions } = store.transaction(() => {
        const previous = key === "ownerLanguage" ? requireProject(projectId).ownerLanguage : undefined;
        const project = store.tasks.updateProject(projectId, { [key]: parsed });
        const questions = key === "ownerLanguage" && project.ownerLanguage !== previous
          ? refreshIterationQuestionCopy(bb.storage.database(), { projectId }, oracleSnapshots) : [];
        return { project, questions };
      });
      oracleSnapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
      if (key === "strictPlanning" && project.strictPlanning !== before) bb.log.info(`strict planning for ${project.prefix}: ${before ?? "off"} → ${project.strictPlanning}`);
      publishProjectsChanged(bb, projectId);
      for (const taskId of questions) bb.realtime.publish("tasks:changed", { taskId, projectId });
      return { projectId, key, value: project[key as ProjectKey] };
    },
  };
}
