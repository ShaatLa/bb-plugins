import { dodEnabled } from "../dod/setting";
import { dodService } from "../dod/service";
import { agentReceiptRefusal, checkReceiptSchema } from "../shared/check-receipt";
import { registeredValidator } from "../checks/receipt-registry";
import { logReceiptChange } from "../checks/receipt-log";
import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { TasksApiStore } from "../api";
import { planGatedStatuses } from "../shared/workflow-policy";
import { publishProjectsChanged } from "../api";
import { gitSyncService } from "../git-sync/service";
import { createGitSyncStore } from "../git-sync/store";
import { STALE_GIT_CONFIG, gitSyncConfigSchema, overlapEnabled } from "../shared/git-sync";
import { ATTENTION_OWNER_ONLY } from "../shared/attention";
import { pauseMode, setPauseMode } from "../pause/store";
import { notifyQueueChanged, queueMode } from "../queue/store";
import { AUTO_DISPATCH_KEY, autoDispatchSetting, setAutoDispatch } from "../queue/auto-settings";
import { REMINDER_INTERVAL_KEY, REMINDER_KEYS, REMINDER_REPEAT_KEY, reminderSettings, setReminderInterval, setReminderRepeat } from "../queue/reminder-settings";
import { startArgsSetting, DEFAULT_START_ARGS } from "../schedule/service";
import { splitArgs } from "../schedule/when";
import { kindState } from "../attention/modes";
import { CHECK_FIELDS, CHECKS_CONFIG_KEYS, CHECKS_ENABLED_OWNER_ONLY, CHECKS_PREFIX, type CheckField } from "../checks/config";
import { checksService } from "../checks/service";
import { WNS_MODE_KEY, setWnsMode, wnsMode } from "../working-not-started/settings";
import { EXECUTOR_HOLDER_ROLES, executorHolderRoles, setExecutorHolderRoles } from "./executor-holder-roles";
import { refreshIterationQuestionCopy } from "../plans/iteration-question-copy";
import { dispatchOracle, type OracleSnapshot } from "../structured/oracle";
import { getLimit } from "../active-limit/store";
import { ACTIVE_LIMIT_OWNER_ONLY } from "../shared/active-limit";
import { SESSION_ROLES_KEY } from "../shared/session-roles";
import { sessionRoleCatalog } from "../session-roles/catalog";
import { replaceCatalog } from "../session-roles/service";
import { PR_EVENT_KEYS, prEventSettings, setPrEventSetting } from "../git-sync/events";
import { REPORT_KEYS, reportEnabled, setReportEnabled, type ReportSettingKey } from "./report-notifications";
import { archiveSettingSchema, maxPlanIterationsSchema, ownerLanguageSchema, autoArchiveAfterDaysSchema, doneFromStatusesSchema, READINESS_OWNER_ONLY, DONE_REVIEW_OWNER_ONLY, PLANNING_OWNER_ONLY, PLAN_EXEMPTION_POLICY_OWNER_ONLY, RECAP_APPROVAL_OWNER_ONLY, STRICT_PLANNING_OWNER_ONLY, planExemptionPolicySchema, planningSchema, staleIdleThresholdSchema, statusNotificationsSchema } from "../shared/project-settings";

// Per-project settings addressable one key at a time; Git settings carry a "git." prefix.
const PROJECT_KEYS = {
  autoArchiveAfterDays: autoArchiveAfterDaysSchema,
  staleIdleMinutes: staleIdleThresholdSchema,
  statusNotifications: statusNotificationsSchema,
  archiveThreadsOnClose: archiveSettingSchema,
  archiveReviewerOnApproval: archiveSettingSchema,
  notifyManagerOnPlanScopeChange: archiveSettingSchema,
  steerReviewerVerdicts: archiveSettingSchema,
  checkReceipt: checkReceiptSchema,
  checkReadiness: archiveSettingSchema,
  doneRequiresReview: archiveSettingSchema,
  doneFromStatuses: doneFromStatusesSchema,
  strictPlanning: archiveSettingSchema,
  planFreeze: archiveSettingSchema,
  overview: archiveSettingSchema,
  maxPlanIterations: maxPlanIterationsSchema,
  ownerLanguage: ownerLanguageSchema,
  planning: planningSchema,
  planExemptionPolicy: planExemptionPolicySchema,
  requireRecapApproval: archiveSettingSchema,
} as const;
type ProjectKey = keyof typeof PROJECT_KEYS;
const GIT_KEYS = Object.keys(gitSyncConfigSchema.shape) as (keyof z.infer<typeof gitSyncConfigSchema>)[];
// Stale-status notices (`attentionMode`: off or live) and the manager are the owner's to change in the project settings; the keys are readable here and refused by `config.set`.
const ATTENTION_KEYS = ["attentionMode", "manager", "autoPause", "queueMode"];
// The builder arguments a scheduled start launches Spawn Gate with, `{key}` replaced by the card key.
const START_ARGS_KEY = "scheduledStartArgs";
// The project's limit on active cards (null is Off) and the revision the owner's write is checked against; the owner changes it in the settings or the top bar.
const ACTIVE_LIMIT_KEY = "activeCardLimit";
export const PROJECT_CONFIG_KEYS = [...Object.keys(PROJECT_KEYS), ...Object.keys(REPORT_KEYS), "dodEnabled", ...ATTENTION_KEYS, AUTO_DISPATCH_KEY, "sessionRoleInstructions", START_ARGS_KEY, ...REMINDER_KEYS, WNS_MODE_KEY, EXECUTOR_HOLDER_ROLES, ...Object.keys(PR_EVENT_KEYS), SESSION_ROLES_KEY, `${SESSION_ROLES_KEY}Revision`, ACTIVE_LIMIT_KEY, `${ACTIVE_LIMIT_KEY}Revision`, ...GIT_KEYS.map((key) => `git.${key}`), ...CHECKS_CONFIG_KEYS];

/** JSON with object keys sorted, so two values compare equal regardless of key order; array order is kept. */
const structural = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) =>
  entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1))) : entry);

function requireKey(key: string) {
  if (!PROJECT_CONFIG_KEYS.includes(key)) throw new Error(`Unknown setting ${key}; known: ${PROJECT_CONFIG_KEYS.join(", ")}`);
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
      dodEnabled: dodEnabled(bb.storage.database(), projectId) ? "on" : "off",
      ...Object.fromEntries(GIT_KEYS.map((key) => [`git.${key}`, git[key] ?? null])),
      "git.overlapEnabled": overlapEnabled(git),
      ...checksService(bb).configValues(projectId),
      requireRecapApproval: project.overview === "on" ? project.requireRecapApproval : "off",
      attentionMode: kindState(bb.storage.database(), projectId).effective.mode,
      autoPause: pauseMode(bb.storage.database(), projectId),
      queueMode: queueMode(bb.storage.database(), projectId),
      [AUTO_DISPATCH_KEY]: autoDispatchSetting(bb.storage.database(), projectId),
      [START_ARGS_KEY]: startArgsSetting(bb.storage.database(), projectId),
      [REMINDER_REPEAT_KEY]: reminderSettings(bb.storage.database(), projectId).repeat,
      [REMINDER_INTERVAL_KEY]: reminderSettings(bb.storage.database(), projectId).intervalMinutes,
      [WNS_MODE_KEY]: wnsMode(bb.storage.database(), projectId),
      [EXECUTOR_HOLDER_ROLES]: executorHolderRoles(bb.storage.database(), projectId),
      [SESSION_ROLES_KEY]: sessionRoleCatalog(bb.storage.database(), projectId).roles,
      [`${SESSION_ROLES_KEY}Revision`]: sessionRoleCatalog(bb.storage.database(), projectId).revision,
      [ACTIVE_LIMIT_KEY]: getLimit(bb.storage.database(), projectId).limit,
      [`${ACTIVE_LIMIT_KEY}Revision`]: getLimit(bb.storage.database(), projectId).revision,
      prEvents: prEventSettings(bb.storage.database(), projectId).events,
      manager: bb.storage.database().prepare<[string], { manager: string | null }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(projectId)?.manager ?? null,
    };
  };
  return {
    "config.get"({ projectId, key }: { projectId: string; key?: string }) {
      if (key !== undefined && Object.hasOwn(REPORT_KEYS, key)) {
        requireProject(projectId);
        return { projectId, values: { [key]: reportEnabled(bb.storage.database(), projectId, REPORT_KEYS[key as ReportSettingKey]) ? "on" : "off" } };
      }
      const all = values(projectId);
      const project = requireProject(projectId);
      // Planning shows when it last changed and what it was before.
      const planningHistory = { planningChangedAt: project.planningChangedAt ?? null, planningPrevious: project.planningPrevious ?? null, planGatedStatuses: planGatedStatuses(project) };
      if (key === undefined) return { projectId, values: { ...all, ...planningHistory } };
      requireKey(key);
      if (key === "sessionRoleInstructions") return { projectId, values: { sessionRoleInstructions: project.sessionRoleInstructions ?? null } };
      return { projectId, values: { [key]: all[key] ?? null, ...(key === "planning" ? planningHistory : {}) } };
    },
    async "config.set"({ projectId, key, value, expected, authorization }: { projectId: string; key: string; value?: unknown; expected?: unknown; authorization?: string }, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      if (key === `${SESSION_ROLES_KEY}Revision`) throw new Error(`${key} is read-only; it is the revision ${SESSION_ROLES_KEY} was read at`);
      if (key === `${ACTIVE_LIMIT_KEY}Revision`) throw new Error(`${key} is read-only; it is the revision ${ACTIVE_LIMIT_KEY} was read at`);
      if (key === ACTIVE_LIMIT_KEY) throw new PluginCliError(ACTIVE_LIMIT_OWNER_ONLY, { code: "owner_only" });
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
      if (authorization !== undefined) throw new Error(`authorization applies to ${SESSION_ROLES_KEY} or dodEnabled only, not ${key}`);
      if (key === "prEventsManager") throw new Error("PR copies to the manager were removed");
      requireKey(key);
      if (key === AUTO_DISPATCH_KEY) {
        // One boolean in its own table, written alone: no confirmation, no owner-only claim (the SDK names no owner), and `updateProject` has no path to it.
        if (expected !== undefined) throw new Error(`${key} does not accept expected`);
        requireProject(projectId);
        const stored = setAutoDispatch(bb.storage.database(), projectId, value);
        publishProjectsChanged(bb, projectId);
        // Turning it on looks at the queue at once, so a slot that is already free is not left waiting for the next minute.
        notifyQueueChanged(projectId);
        return { projectId, key, value: stored };
      }
      if (expected !== undefined && !key.startsWith("git.") && key !== SESSION_ROLES_KEY) throw new Error(`expected applies to git.* keys only, not ${key}`);
      if (key === "checkReceipt") {
        const next = checkReceiptSchema.parse(value);
        const change = store.transaction(() => {
          const project = requireProject(projectId);
          const before = project.checkReceipt ?? null;
          if (JSON.stringify(before) === JSON.stringify(next)) return null;
          const refusal = agentReceiptRefusal(before, next);
          if (refusal) throw new Error(`${refusal}. Change it in the ${project.prefix} project settings.`);
          const registration = next && registeredValidator(next.validatorId);
          const updated = store.tasks.updateProject(projectId, { checkReceipt: next });
          return { before, after: updated.checkReceipt ?? null, prefix: updated.prefix, registration };
        });
        if (change) {
          logReceiptChange(bb, change.prefix, change.before, change.after, change.registration);
          publishProjectsChanged(bb, projectId);
        }
        return { projectId, key, value: next };
      }
      // The owner changes planning in the project settings (updateProject from the app); no setting call proves the caller is the owner.
      if (key === "checkReadiness") throw new Error(READINESS_OWNER_ONLY);
      if (key === "doneRequiresReview") throw new Error(DONE_REVIEW_OWNER_ONLY);
      if (key === "planning") throw new Error(PLANNING_OWNER_ONLY);
      if (key === "planExemptionPolicy") throw new PluginCliError(PLAN_EXEMPTION_POLICY_OWNER_ONLY, { code: "owner_only" });
      if (key === "sessionRoleInstructions") throw new PluginCliError("Session role instructions are changed by the owner in project settings", { code: "owner_only" });
      if (key === "requireRecapApproval") throw new PluginCliError(RECAP_APPROVAL_OWNER_ONLY, { code: "owner_only" });
      // Agents turn strict planning on (the project manager does); turning it off is the owner's.
      if (key === "maxPlanIterations") throw new PluginCliError("The plan iteration limit is changed by the owner in project settings", { code: "owner_only" });
      if ((key === "strictPlanning" || key === "planFreeze" || key === "overview") && value === "off") throw new PluginCliError(STRICT_PLANNING_OWNER_ONLY, { code: "owner_only" });
      if (key === "autoPause" && value === "ab") throw new Error("the A/B trial was ended; choose on or off");
      if (key === "autoPause" && value === "off") {
        requireProject(projectId);
        setPauseMode(bb.storage.database(), projectId, "off");
        publishProjectsChanged(bb, projectId);
        return { projectId, key, value: "off" };
      }
      if (key === "queueMode") throw new Error("the work queue mode (off, on) is changed by the owner in the project settings");
      if (ATTENTION_KEYS.includes(key)) throw new Error(ATTENTION_OWNER_ONLY);
      requireProject(projectId);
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
      if (key.startsWith(CHECKS_PREFIX)) {
        // `enabled` is the owner's, changed only from the project settings UI; every other field is validated and written alone.
        if (key === `${CHECKS_PREFIX}enabled`) throw new Error(CHECKS_ENABLED_OWNER_ONLY);
        const field = key.slice(CHECKS_PREFIX.length) as CheckField;
        if (!CHECK_FIELDS.includes(field)) throw new Error(`Unknown setting ${key}`);
        checksService(bb).setField(projectId, field, value);
        return { projectId, key, value: checksService(bb).configValues(projectId)[key] ?? null };
      }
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
      if (key === "doneFromStatuses") {
        // A JSON array, or "a, b" like the git list keys; an empty value means any status.
        const ids = value === undefined || value === null || value === "" ? [] : typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : value;
        const next = doneFromStatusesSchema.parse(ids);
        const change = store.transaction(() => {
          const before = requireProject(projectId).doneFromStatuses ?? [];
          const updated = store.tasks.updateProject(projectId, { doneFromStatuses: next });
          return { before, after: updated.doneFromStatuses ?? [], prefix: updated.prefix };
        });
        if (JSON.stringify(change.before) !== JSON.stringify(change.after)) {
          bb.log.info(`done from statuses for ${change.prefix}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}`);
          publishProjectsChanged(bb, projectId);
        }
        return { projectId, key, value: change.after };
      }
      // Project settings are string enums; "45" parsed as JSON arrives as a number.
      const parsed = PROJECT_KEYS[key as ProjectKey].parse(typeof value === "number" ? String(value) : value);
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
