import { choiceLabel } from "../shared/staffing-pair";
import { cliCommand, type PluginCliResult, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { tasksRpcContract } from "../shared/contract";
import type { StaffingRoleView, StaffingView } from "../shared/staffing";

type Domain = Pick<PluginRpcHandlers<typeof tasksRpcContract>, "getStaffing" | "getStaffingSetting">;

/** Helpers owned by cli/index.ts, injected so this module never imports the big CLI file. Reads only: every staffing write is the agent tool, which carries the verified caller. */
export interface StaffingCliHost {
  domain: Domain;
  group(name: string, summary: string, subcommands: readonly (readonly [string, string])[]): ReturnType<typeof cliCommand>;
  guard(action: () => Promise<string | PluginCliResult>): Promise<PluginCliResult>;
  task(address: string): Promise<{ id: string; key: string; projectId: string }>;
}

const JSON_OPTION = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const KEY = { name: "key-or-id", description: "Task key such as ABC-12 or its ULID", required: true } as const;

const tuple = (role: StaffingRoleView) => role.launch ? `${role.launch.providerId}/${role.launch.modelId} ${role.launch.effort}${role.launch.tier ? ` (tier ${role.launch.tier})` : ""}` : null;
function roleLine(role: StaffingRoleView): string {
  const lead = role.leadProposal ? `lead ${role.leadProposal.pair ? choiceLabel(role.leadProposal.pair) : role.leadProposal.profile}` : "lead -";
  const planner = role.plannerProposal ? `planner ${role.plannerProposal.pair ? choiceLabel(role.plannerProposal.pair) : role.plannerProposal.profile}` : "planner -";
  const effective = role.effective ? `${role.effective.pair ? choiceLabel(role.effective.pair) : role.effective.profile} (${role.effective.how} by ${role.effective.by})` : "not agreed";
  const launched = role.launch ? ` · started ${role.launch.threadId} with ${tuple(role)}${role.launch.fallbackReason ? ` (fallback: ${role.launch.fallbackReason})` : ""}, attachment ${role.launch.attachment}, launch attempt ${role.launch.attemptId}${role.launch.successorOf ? `, successor of ${role.launch.successorOf.previousThreadId} (attempt ${role.launch.successorOf.previousAttemptId}): ${role.launch.successorOf.reason}` : ""}` : "";
  return `  ${role.role} [r${role.revision}] ${role.state}: ${lead}, ${planner} → ${effective}${role.hold ? ` · held: ${role.hold.code}` : ""}${launched}${role.hold ? `\n    ${role.hold.message}` : ""}`;
}

export function describeStaffing(view: StaffingView): string {
  const lines = [`${view.key} staffing: ${view.enabled ? "on" : "off"}; lead ${view.leadThread ?? "-"}, manager ${view.manager ?? "-"}, planner ${view.plannerThread ?? "-"}`];
  if (view.missingDeclaration) lines.push("The plan is approved, but the lead has not declared the roles (work_board_staffing action declare).");
  for (const round of view.rounds) {
    lines.push(`Round ${round.number} (${round.state}, revision ${round.revision}${round.imported ? ", imported" : ""}) declared by ${round.declaredBy}${round.acting ? " (manager acting as lead)" : ""}`);
    lines.push(...round.roles.map(roleLine));
  }
  return lines.join("\n");
}

export function describeLog(view: StaffingView): string {
  const rows = view.rounds.slice().reverse().flatMap((round) => round.events.map((event) => `${event.createdAt}  #${event.seq}  round ${round.number}${event.role ? `  ${event.role}` : ""}  ${event.kind}  ${event.actor}  ${JSON.stringify(event.data)}`));
  return rows.join("\n") || "No staffing history.";
}

export function staffingCliCommands(host: StaffingCliHost) {
  const { domain, guard } = host;
  return {
    staffing: host.group("staffing", "How a card's launch roles are staffed: the lead and the planner agree on a Spawn Gate catalog selection, then the session starts. Reads only; steps are taken with the work_board_staffing tool", [
      ["show", "Show the current round: roles, both proposals, the agreement, holds and the started session"],
      ["log", "Show every staffing event of the card in committed order"],
      ["catalog", "Show the staffing mode, catalog readiness and available strength and effort pairs"],
    ]),
    "staffing show": cliCommand({
      summary: "Show a card's staffing: declared roles, the lead's and the planner's proposals, the agreement, holds and the confirmed launch",
      positionals: [KEY],
      options: { json: JSON_OPTION },
      run: (input) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        const view = await domain.getStaffing({ taskId: task.id });
        return input.options.json ? JSON.stringify(view) : describeStaffing(view);
      }),
    }),
    "staffing catalog": cliCommand({
      summary: "Show the staffing catalog for a card's tracker",
      positionals: [KEY],
      options: { json: JSON_OPTION },
      run: (input) => guard(async () => {
        const { projectId } = await host.task(input.positionals["key-or-id"]);
        const catalog = await domain.getStaffingSetting({ projectId });
        if (input.options.json) return JSON.stringify(catalog);
        const lines = [`Staffing v${catalog.protocol ?? 1} · catalog ${catalog.readiness ?? "unavailable"}`];
        if (catalog.protocol !== 2 && catalog.readiness === "ready") lines.push("Read profile keys with bb agent-spawn-gate profiles list");
        for (const choice of catalog.choices ?? []) lines.push(`  ${choice.role} · ${choice.strength} · ${choice.efforts.join(", ")}`);
        return lines.join("\n");
      }),
    }),
    "staffing log": cliCommand({
      summary: "Show the card's staffing log: roles, proposals with reasons and the limits reading, matches, decisions, overrides, holds, refusals, emergency starts and outcomes",
      positionals: [KEY],
      options: { json: JSON_OPTION },
      run: (input) => guard(async () => {
        const task = await host.task(input.positionals["key-or-id"]);
        const view = await domain.getStaffing({ taskId: task.id });
        return input.options.json ? JSON.stringify({ key: view.key, rounds: view.rounds.map((round) => ({ id: round.id, number: round.number, state: round.state, events: round.events })), outcomes: view.outcomes }) : describeLog(view);
      }),
    }),
  };
}
