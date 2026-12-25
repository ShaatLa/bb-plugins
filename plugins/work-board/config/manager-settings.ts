import { PluginCliError, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged } from "../api";
import { writeActiveCardLimit } from "../active-limit";
import { writeAutoLimitSetting } from "../active-limit/auto";
import { getAutoLimit } from "../active-limit/store";
import { assignManager } from "../attention/manager-claim";
import { configuredManager, getModeRow, kindState } from "../attention/modes";
import { readOracleSettings, uiOracleEnabled, writeOracleBinding, writeOracleCardSetting, writeOracleMode, writeUiOracleEnabled } from "../attention/oracle-settings";
import { ORACLE_CARD_SETTINGS, oracleSettingOf, type OracleCardSetting } from "../shared/oracle";
import { attentionService } from "../attention/service";
import { consumeManagerGrant, currentManagerGrantAuthority } from "../manager-grants/grants";
import { pauseMode, setPauseMode } from "../pause/store";
import { notifyQueueChanged, queueMode, setQueueMode } from "../queue/store";
import { TRIAGE_KEY, setTriageEnabled, triageEnabled } from "../triage/store";
import { activeCardLimitSchema, isAutoLimitKey } from "../shared/active-limit";
import { managerProblemText } from "../shared/attention";
import { archiveSettingSchema, maxPlanIterationsSchema, planExemptionPolicySchema, planningSchema, sessionRoleInstructionsSchema } from "../shared/project-settings";
import { assertNoSecrets } from "../shared/secret-guard";
import { DEFAULT_TASK_STATUSES, type TaskStatusDefinition } from "../shared/statuses";
import { isCanceledStatus } from "../shared/status-roles";
import { writeProjectUpdate } from "./project-update";

/**
 * The settings an agent cannot change on its own: the project's current manager changes them with a one-use authorization, the owner in the app.
 * Each is one row here: who may do it without an authorization, the value it takes, and what the authorization is bound to besides the value.
 */
export const AUTHORIZE_SETTING_TOOL = "work_board_authorize_project_setting";
export const STATUS_FLAG_PREFIX = "statusRequiresApprovedPlan.";
const threadOrNull = z.string().startsWith("thr_").nullable();

const SETTINGS = {
  activeCardLimit: { subject: "the active-card limit is changed", schema: activeCardLimitSchema },
  activeCardLimitAuto: { subject: "the automatic active-card limit is turned on or off", schema: archiveSettingSchema },
  activeCardLimitMin: { subject: "the lower bound of the automatic active-card limit is changed", schema: activeCardLimitSchema },
  activeCardLimitMax: { subject: "the upper bound of the automatic active-card limit is changed", schema: activeCardLimitSchema },
  planning: { subject: "planning is changed", schema: planningSchema },
  maxPlanIterations: { subject: "the plan iteration limit is changed", schema: maxPlanIterationsSchema },
  planExemptionPolicy: { subject: "the plan exemption policy is changed", schema: planExemptionPolicySchema },
  planFreeze: { subject: "plan freeze is turned off", schema: archiveSettingSchema },
  strictPlanning: { subject: "strict planning is turned off", schema: archiveSettingSchema },
  [TRIAGE_KEY]: { subject: "triage is turned off", schema: archiveSettingSchema },
  autoPause: { subject: "automatic pause is turned on", schema: archiveSettingSchema },
  queueMode: { subject: "the work queue mode (off, on) is changed", schema: archiveSettingSchema },
  attentionMode: { subject: "stale-status notices are changed", schema: z.enum(["off", "live"]) },
  manager: { subject: "the manager thread is changed", schema: threadOrNull },
  sessionRoleInstructions: { subject: "session role instructions are changed", schema: sessionRoleInstructionsSchema },
  oracleMode: { subject: "the Oracle mode is changed", schema: z.enum(["test", "autonomous"]) },
  oracleThread: { subject: "the Oracle thread is changed", schema: threadOrNull },
  oracleSessionType: { subject: "the Oracle session type is changed", schema: ORACLE_CARD_SETTINGS.sessionType },
  oracleCardProject: { subject: "the per-card Oracle project is changed", schema: ORACLE_CARD_SETTINGS.cardProject },
  oracleTier: { subject: "the per-card Oracle model tier is changed", schema: ORACLE_CARD_SETTINGS.tier },
  oracleReasoning: { subject: "the per-card Oracle reasoning level is changed", schema: ORACLE_CARD_SETTINGS.reasoning },
  uiOracleEnabled: { subject: "the UI Oracle is turned on or off", schema: archiveSettingSchema },
  uiOracleMode: { subject: "the UI Oracle mode is changed", schema: z.enum(["test", "autonomous"]) },
  uiOracleThread: { subject: "the UI Oracle thread is changed", schema: threadOrNull },
  uiOracleSessionType: { subject: "the UI Oracle session type is changed", schema: ORACLE_CARD_SETTINGS.sessionType },
  uiOracleCardProject: { subject: "the per-card UI Oracle project is changed", schema: ORACLE_CARD_SETTINGS.cardProject },
  uiOracleTier: { subject: "the per-card UI Oracle model tier is changed", schema: ORACLE_CARD_SETTINGS.tier },
  uiOracleReasoning: { subject: "the per-card UI Oracle reasoning level is changed", schema: ORACLE_CARD_SETTINGS.reasoning },
} as const;
const STATUS_FLAG = { subject: "which statuses need an approved plan is changed", schema: z.boolean() };

const settingOf = (key: string) => key.startsWith(STATUS_FLAG_PREFIX) ? STATUS_FLAG : Object.hasOwn(SETTINGS, key) ? SETTINGS[key as keyof typeof SETTINGS] : undefined;
export const isManagerSetting = (key: string) => settingOf(key) !== undefined;

/** The directions every agent keeps: turning a plan gate on, and automatic pause off. */
export function openToAgents(key: string, value: unknown): boolean {
  if (key === "planFreeze" || key === "strictPlanning" || key === TRIAGE_KEY) return value !== "off";
  return key === "autoPause" && value === "off";
}

export function managerSettingRefusal(key: string): PluginCliError {
  // Triage has no switch in the app, so its refusal names no owner path.
  const ui = key !== TRIAGE_KEY;
  const ownerWhere = key === "activeCardLimit" || isAutoLimitKey(key) ? "the Active cards menu on the board" : "the project settings";
  return new PluginCliError(`${settingOf(key)!.subject} by the project manager${ui ? " or the owner" : ""}. The manager prepares a one-use authorization with ${AUTHORIZE_SETTING_TOOL} and passes it as --authorization${ui ? `; the owner uses ${ownerWhere}` : ""}.`, { code: "owner_only" });
}

/**
 * The owner's app routes take no authorization, so a plugin caller writes there only what every agent may; the manager uses config.set.
 * `writes` names what the request would set by its config keys; other fields pass.
 */
export function refusePluginWrite(context: ExperimentalPluginRpcHandlerContext | undefined, writes: Record<string, unknown>): void {
  if (context?.experimental_caller?.kind !== "plugin") return;
  const closed = Object.entries(writes).find(([key, value]) => value !== undefined && isManagerSetting(key) && !openToAgents(key, value));
  if (closed) throw managerSettingRefusal(closed[0]);
}

/** The status flags a whole status list would change, by their config keys. An omitted flag keeps the stored one. */
export function statusFlagWrites(project: { statuses?: TaskStatusDefinition[] | undefined } | undefined, statuses: TaskStatusDefinition[] | undefined): Record<string, boolean> {
  const stored = new Map(statusesOf(project ?? {}).map((status) => [status.id, status.requiresApprovedPlan === true]));
  return Object.fromEntries((statuses ?? []).flatMap((status) => status.requiresApprovedPlan === undefined || status.requiresApprovedPlan === stored.get(status.id)
    ? [] : [[`${STATUS_FLAG_PREFIX}${status.id}`, status.requiresApprovedPlan]]));
}

/**
 * Making a status canceled erases its approved-plan flag, so an agent's write is also judged by the flags it saved, not only the ones it sent.
 * Call inside the write transaction: the refusal rolls the whole write back. A removed status takes its flag with it.
 */
export function assertPlanFlagsKept(before: { statuses?: TaskStatusDefinition[] | undefined } | undefined, after: { statuses?: TaskStatusDefinition[] | undefined }): void {
  const kept = new Map(statusesOf(after).map((status) => [status.id, status.requiresApprovedPlan === true]));
  const cleared = statusesOf(before ?? {}).find((status) => status.requiresApprovedPlan === true && kept.get(status.id) === false);
  if (!cleared) return;
  const key = `${STATUS_FLAG_PREFIX}${cleared.id}`;
  throw new PluginCliError(`This change would clear the approved-plan requirement of status \`${cleared.id}\` (the canceled status never requires a plan): ${managerSettingRefusal(key).message} Set ${key} to false first.`, { code: "owner_only" });
}

/** The one validator of the authorization tool and of the write, so both bind the same canonical value. */
export function normalizeManagerSetting(key: string, value: unknown): unknown {
  const setting = settingOf(key);
  if (!setting) throw new Error(`${key} is not a setting that takes a manager authorization`);
  if (key === "autoPause" && value === "ab") throw new Error("the A/B trial was ended; choose on or off");
  const parsed = setting.schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid value for ${key}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  if (key === "sessionRoleInstructions") assertNoSecrets((parsed.data as string | null) ?? undefined, "session role instructions");
  return parsed.data;
}

/** `expected` is the active-card limit's revision, and belongs to no other setting here. */
export function checkExpected(key: string, expected: unknown): void {
  if (key !== "activeCardLimit") {
    if (expected !== undefined) throw new Error(`${key} does not accept expected`);
  } else if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0) {
    throw new Error("activeCardLimit is written against the revision it was read at: pass expected (CLI: --expected-revision), the activeCardLimitRevision value of config get");
  }
}

function requireProject(store: TasksApiStore, projectId: string) {
  const project = store.tasks.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

const statusesOf = (project: { statuses?: TaskStatusDefinition[] | undefined }): TaskStatusDefinition[] => project.statuses?.length ? project.statuses : [...DEFAULT_TASK_STATUSES];

function statusOf(store: TasksApiStore, projectId: string, key: string) {
  const project = requireProject(store, projectId);
  const id = key.slice(STATUS_FLAG_PREFIX.length);
  const status = statusesOf(project).find((entry) => entry.id === id);
  if (!status) throw new Error(`status \`${id}\` is not in this project (statuses: ${statusesOf(project).map((entry) => entry.id).join(", ")})`);
  return { project, status };
}

/** The stored value (with its generation or identity) an authorization is bound to, so a write over a change made meanwhile is refused. */
function priorOf(bb: BbPluginApi, store: TasksApiStore, projectId: string, key: string, expected: unknown): unknown {
  const db = bb.storage.database();
  const project = requireProject(store, projectId);
  const oracle = oracleSettingOf(key);
  if (oracle) {
    const settings = readOracleSettings(db, projectId, oracle.audience);
    const { mode, generation, bbProjectId, threadId } = settings;
    if (oracle.setting === "enabled") return { enabled: uiOracleEnabled(db, projectId) ? "on" : "off", generation };
    if (oracle.setting === "mode") return { mode, generation };
    if (oracle.setting === "thread") return { bbProjectId, threadId, generation };
    const current = { sessionType: settings.sessionType, cardProject: settings.cardProjectId, tier: settings.tier, reasoning: settings.reasoning };
    return { [key]: current[oracle.setting as OracleCardSetting], generation };
  }
  if (key.startsWith(STATUS_FLAG_PREFIX)) {
    const { status } = statusOf(store, projectId, key);
    return { id: status.id, name: status.name, flag: status.requiresApprovedPlan === true };
  }
  switch (key as Exclude<keyof typeof SETTINGS, `oracle${string}` | `uiOracle${string}`>) {
    case "activeCardLimit": return { revision: expected };
    case "activeCardLimitAuto": return getAutoLimit(db, projectId).auto ? "on" : "off";
    case "activeCardLimitMin": return getAutoLimit(db, projectId).min;
    case "activeCardLimitMax": return getAutoLimit(db, projectId).max;
    case "planning": return project.planning ?? "off";
    case "maxPlanIterations": return project.maxPlanIterations ?? null;
    case "planExemptionPolicy": return project.planExemptionPolicy ?? "off";
    case "planFreeze": return project.planFreeze ?? "off";
    case "strictPlanning": return { planFreeze: project.planFreeze ?? "off" };
    case "triage": return triageEnabled(db, projectId) ? "on" : "off";
    case "autoPause": return pauseMode(db, projectId);
    case "queueMode": return queueMode(db, projectId);
    case "attentionMode": return { mode: kindState(db, projectId).effective.mode, generation: getModeRow(db, projectId).effective_generation, manager: configuredManager(db, projectId) };
    case "manager": return configuredManager(db, projectId);
    case "sessionRoleInstructions": return project.sessionRoleInstructions ?? null;
  }
}

/** The exact change an authorization covers: the tool stores it and the write rebuilds it from the current state. An impossible change has none. */
export function settingGrantRequest(bb: BbPluginApi, store: TasksApiStore, projectId: string, key: string, value: unknown, expected: unknown) {
  if (key.startsWith(STATUS_FLAG_PREFIX) && value === true) {
    const { project, status } = statusOf(store, projectId, key);
    if (isCanceledStatus(project, status.id)) throw new Error("The canceled status can never require an approved plan");
  }
  return {
    kind: "project_setting_set", projectId, key, value, prior: priorOf(bb, store, projectId, key, expected),
    managerRevision: currentManagerGrantAuthority(bb.storage.database(), projectId)?.revision ?? 0,
  };
}

/**
 * Write one setting with the manager's authorization. Host checks come first; the writer then consumes the authorization inside its own write
 * transaction, against the state at that moment, so a refusal, an error or a conflict keeps it. Returns the normalized value that was saved.
 */
export async function writeManagerSetting(bb: BbPluginApi, store: TasksApiStore, input: { projectId: string; key: string; value: unknown; expected?: unknown; authorization: string }): Promise<unknown> {
  const { projectId, key, expected, authorization } = input;
  const db = bb.storage.database();
  checkExpected(key, expected);
  const value = normalizeManagerSetting(key, input.value);
  const project = requireProject(store, projectId);
  let actor = "";
  const authorize = () => actor = consumeManagerGrant(db, authorization, projectId, settingGrantRequest(bb, store, projectId, key, value, expected), AUTHORIZE_SETTING_TOOL);
  const published = () => publishProjectsChanged(bb, projectId);

  if (key.startsWith(STATUS_FLAG_PREFIX)) {
    const { project: current, status } = statusOf(store, projectId, key);
    writeProjectUpdate(bb, store, { projectId, statuses: statusesOf(current).map((entry) => entry.id === status.id ? { ...entry, requiresApprovedPlan: value as boolean } : entry) }, authorize);
  } else if (key === "activeCardLimit") {
    await writeActiveCardLimit(bb, store, { projectId, limit: value as number | null, expectedRevision: expected as number }, authorize);
  } else if (isAutoLimitKey(key)) {
    await writeAutoLimitSetting(bb, store, { projectId, key, value }, authorize);
  } else if (key === TRIAGE_KEY) {
    setTriageEnabled(db, projectId, value === "on", authorize); published(); notifyQueueChanged(projectId);
  } else if (key === "autoPause") {
    setPauseMode(db, projectId, value as "off" | "on", authorize); published();
  } else if (key === "queueMode") {
    setQueueMode(db, projectId, value as "off" | "on", "owner", authorize); published();
  } else if (key === "attentionMode") {
    await attentionService(bb).setMode({ trackerId: projectId, mode: value as "off" | "live" }, authorize); published();
  } else if (key === "manager") {
    if (value !== null) {
      const lookup = await attentionService(bb).lookupManager(value as string);
      if (lookup.status !== "usable") throw new Error(managerProblemText(lookup) ?? "That thread cannot be the manager");
    }
    assignManager(bb, projectId, value as string | null, authorize);
  } else if (oracleSettingOf(key)) {
    const { audience, setting } = oracleSettingOf(key)!;
    if (setting === "enabled") writeUiOracleEnabled(bb, projectId, value === "on", authorize);
    else if (setting === "mode") writeOracleMode(bb, projectId, value as "test" | "autonomous", authorize, audience);
    else if (setting === "thread") await writeOracleBinding(bb, projectId, { threadId: value as string | null }, authorize, audience);
    else writeOracleCardSetting(bb, projectId, setting as OracleCardSetting, value as string | null, authorize, audience);
  } else {
    writeProjectUpdate(bb, store, { projectId, [key]: value }, authorize);
  }
  bb.log.info(`project setting ${key} for ${project.prefix} changed by manager @thread:${actor}`);
  return value;
}
