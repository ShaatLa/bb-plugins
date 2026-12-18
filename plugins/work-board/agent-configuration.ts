import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { REGISTER_GRANT_TOOL, parameters as grant } from "./active-limit/resolution/grant-tool";
import { TOOL_NAME as closeTool } from "./active-limit/resolution/service";
import { parameters as close } from "./active-limit/resolution/tool";
import {
  ATTACH_CREATED_CARD_CHILD_TOOL, CLAIM_CREATED_CARD_LEAD_TOOL, CREATE_FROM_SOURCE_TOOL,
  attachParameters, claimParameters, createParameters,
} from "./created-cards/tools";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL } from "./plan-exemption/service";
import { ORACLE_ANSWER_TOOL } from "./structured/oracle";
import { PR_CONTRIBUTOR_TOOL } from "./review-gate/contributor-tool";
import { isActiveRole, sessionRoleCatalog } from "./session-roles/catalog";
import { CARD_SESSION_ROLE_TOOL } from "./session-roles/card-tool";
import { SESSION_ROLE_AUTHORIZE_TOOL, parameters as changeRole } from "./session-roles/tool";
import { STAFFING_TOOL, toolParameters } from "./staffing";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Profile = "manager" | "lead" | "planner" | "worker" | "full";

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
  compact(REGISTER_GRANT_TOOL, grant, { key: "Decision card", decisionId: "Owner question", decisionRevision: "Answer revision", optionId: "Chosen option", pairs: "Approved attempts and historical children" }),
  compact(closeTool, close, { key: "", attemptId: "", reservationId: "", childThreadId: "" }),
];
const leadTools = [
  compact(CREATE_FROM_SOURCE_TOOL, createParameters, {
    sourceKey: "Open card you lead", title: "", description: "", dodItems: "Required when dodEnabled: 1–10 Definition of done items", requestId: "Retry with same id and text",
  }),
  compact(CLAIM_CREATED_CARD_LEAD_TOOL, claimParameters, { key: "" }),
  compact(ATTACH_CREATED_CARD_CHILD_TOOL, attachParameters, { key: "", threadId: "Own child only", role: "Active non-lead role" }),
];
const staffing = compact(STAFFING_TOOL, toolParameters, {
  action: "", key: "", role: "", roles: "declare", pair: "v2 catalog", profile: "Spawn Gate profile key",
  reason: "", heavyReason: "propose: justify over-target heavy use", choose: "decide: whose proposal",
  expectedRevision: "decide/override/successor: role revision from staffing show",
  previousAttemptId: "successor: last confirmed launch from staffing show --json",
  plannerThreadId: "select_planner: attached planner", inputs: "", aboveDefaultReason: "Justify exceeding default tier",
  providerId: "emergency/successor with modelId and effort instead of profile",
});

function selection(profile: Profile) {
  // A session can gain authority before its provider rebuilds this catalog.
  // Always advertise all actions. Only the live handlers decide permissions.
  const full = profile === "full";
  return [
    CARD_SESSION_ROLE_TOOL, PR_CONTRIBUTOR_TOOL, PLAN_EXEMPTION_AUTHORIZE_TOOL,
    "work_board_claim_manager", "work_board_authorize_dod", "work_board_sync_project", ORACLE_ANSWER_TOOL,
    ...managerTools.map(tool => full || profile === "manager" ? tool.name : tool),
    ...leadTools.map(tool => full || profile === "lead" ? tool.name : tool),
    full || profile === "lead" || profile === "planner" ? staffing.name : staffing,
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
    case "planner": return "planner";
    case "executor": case "impl": case "qa": case "reader": case "critic": case "scout": case "designer": return "worker";
    default: return "full";
  }
}

export function configureAgents(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.agents.configure(({ project, thread }) => {
    let profile: Profile = "full";
    try { profile = profileFor(db, project.id, thread.id); }
    catch { bb.log.warn("Could not read agent roles. Retaining full Work Board tool guidance."); }
    return { tools: selection(profile), skills: ["work-board"] };
  });
}
