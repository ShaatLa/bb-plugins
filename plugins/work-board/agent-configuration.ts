import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { REGISTER_GRANT_TOOL, parameters as grant } from "./active-limit/resolution/grant-tool";
import { TOOL_NAME as closeTool } from "./active-limit/resolution/service";
import { parameters as close } from "./active-limit/resolution/tool";
import {
  ATTACH_CREATED_CARD_CHILD_TOOL, CLAIM_CREATED_CARD_LEAD_TOOL, CREATE_FROM_SOURCE_TOOL,
  attachParameters, claimParameters, createParameters,
} from "./created-cards/tools";
import { REPORT_TOOL } from "./api/report-tool";
import { AUTHORIZE_SETTING_TOOL } from "./config/manager-settings";
import { parameters as changeSetting } from "./config/manager-settings-tool";
import { isOracleSession } from "./db/oracle-routes";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL } from "./plan-exemption/service";
import { REVIEW_TOOL } from "./review/tool";
import { ORACLE_NAMES } from "./shared/oracle";
import { ORACLE_ANSWER_TOOL } from "./structured/oracle";
import { isActiveRole, sessionRoleCatalog } from "./session-roles/catalog";
import { CARD_SESSION_ROLE_TOOL } from "./session-roles/card-tool";
import { SESSION_ROLE_AUTHORIZE_TOOL, parameters as changeRole } from "./session-roles/tool";
import { TRIAGE_TOOL, parameters as triage } from "./triage/tool";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Profile = "manager" | "lead" | "worker" | "full";

// Only edit field documentation on a fresh projection. In particular, "description" can
// itself be a property of the input. Never strip keys recursively or mutate the validator.
function compact<T extends z.ZodObject>(name: string, schema: T, hints: Partial<Record<keyof T["shape"], string>>) {
  const parameters = schema.toJSONSchema({ io: "input" });
  for (const [key, hint] of Object.entries(hints)) {
    const field = parameters.properties?.[key];
    if (typeof field !== "object") continue;
    if (hint) field.description = String(hint);
    else delete field.description;
  }
  return { name, parameters };
}

const managerTools = [
  compact(SESSION_ROLE_AUTHORIZE_TOOL, changeRole, {
    project: "catalog: tracker prefix/id", roles: "catalog: complete ordered list", expectedRevision: "catalog: sessionRolesRevision",
    key: "attach/correct", threadId: "attach/correct target", role: "attach/correct key. null clears on correct",
  }),
  compact(AUTHORIZE_SETTING_TOOL, changeSetting, { project: "Tracker prefix or id", key: "As in config set", value: "As in config set", expected: "activeCardLimit: activeCardLimitRevision" }),
  compact(REGISTER_GRANT_TOOL, grant, { key: "Decision card", decisionId: "Owner question", decisionRevision: "Answer revision", optionId: "Chosen option", pairs: "Approved attempts and historical children" }),
  compact(closeTool, close, { key: "", attemptId: "", reservationId: "", childThreadId: "" }),
  compact(TRIAGE_TOOL, triage, { key: "", route: "", reason: "One line" }),
];
const leadTools = [
  compact(CREATE_FROM_SOURCE_TOOL, createParameters, {
    sourceKey: "Open card you lead", title: "", description: "", dodItems: "Required when dodEnabled: 1–10 Definition of done items", requestId: "Retry with same id and text",
  }),
  compact(CLAIM_CREATED_CARD_LEAD_TOOL, claimParameters, { key: "" }),
  compact(ATTACH_CREATED_CARD_CHILD_TOOL, attachParameters, { key: "", threadId: "Own child only", role: "Active non-lead role" }),
];
function selection(profile: Profile) {
  // A session can gain authority before its provider rebuilds this catalog.
  // Always advertise all actions. Only the live handlers decide permissions.
  // The review tool is the exception: the manager and lead profiles omit it. Its handler takes any attached session but the lead.
  const full = profile === "full";
  return [
    CARD_SESSION_ROLE_TOOL, PLAN_EXEMPTION_AUTHORIZE_TOOL, "work_board_report_plan_defect",
    "work_board_claim_manager", "work_board_authorize_dod", "work_board_check_dod", "work_board_authorize_decision", "work_board_sync_project", ORACLE_ANSWER_TOOL,
    REPORT_TOOL,
    ...managerTools.map(tool => full || profile === "manager" ? tool.name : tool),
    ...leadTools.map(tool => full || profile === "lead" ? tool.name : tool),
    ...(full || profile === "worker" ? [REVIEW_TOOL] : []),
  ];
}

function profileFor(db: Database, project: string, thread: string): Profile {
  const projects = db.prepare<[string], { id: string; manager: string | null }>(
    "SELECT p.id, m.manager FROM projects p LEFT JOIN attention_manager m ON m.tracker_id=p.id WHERE p.linked_bb_project_id=? LIMIT 2",
  ).all(project);
  if (projects.length !== 1) return "full";
  const tracker = projects[0]!;
  const roles = db.prepare<[string], { project_id: string; role: string | null; historical_lead: number }>(
    `SELECT DISTINCT t.project_id, l.role, l.historical_lead FROM task_threads l
     JOIN tasks t ON t.id=l.task_id WHERE l.thread_id=? AND t.archived_at IS NULL LIMIT 2`,
  ).all(thread);
  if (tracker.manager === thread) return roles.length ? "full" : "manager";
  if (roles.length !== 1 || roles[0]!.project_id !== tracker.id || roles[0]!.historical_lead) return "full";
  const role = roles[0]!.role;
  if (!role || !isActiveRole(sessionRoleCatalog(db, tracker.id), role)) return "full";
  switch (role) {
    case "lead": return "lead";
    case "planner": case "executor": case "impl": case "qa": case "reader": case "critic": case "scout": case "designer": return "worker";
    default: return "full";
  }
}

/**
 * A card's own Oracle answers one tool call and starts with that tool alone. A session the settings name as a permanent Oracle keeps the
 * full set, also when it once was a card's Oracle. It answers in its first turn, before it has a history row: until then its project and
 * title name it.
 */
function isCardOracle(db: Database, project: string, thread: { id: string; title: string | null }): boolean {
  const starting = () => db.prepare<[string, string | null, string, string, string | null, string], { one: number }>(
    `SELECT 1 AS one FROM oracle_settings WHERE (session_type='card' AND card_project_id=? AND instr(?, ?)=1)
       OR (ui_session_type='card' AND ui_card_project_id=? AND instr(?, ?)=1)`,
  ).get(project, thread.title, `${ORACLE_NAMES.decision} · `, project, thread.title, `${ORACLE_NAMES.ui} · `);
  return (isOracleSession(db, thread.id) || Boolean(starting()))
    && !db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM oracle_settings WHERE thread_id=? OR ui_thread_id=?").get(thread.id, thread.id);
}

export function configureAgents(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.agents.configure(({ project, thread }) => {
    let profile: Profile = "full";
    try {
      if (isCardOracle(db, project.id, thread)) return { tools: [ORACLE_ANSWER_TOOL], skills: ["work-board-oracle"] };
      profile = profileFor(db, project.id, thread.id);
    }
    catch { bb.log.warn("Could not read agent roles. Retaining full Work Board tool guidance."); }
    return { tools: selection(profile), skills: ["work-board"] };
  });
}
