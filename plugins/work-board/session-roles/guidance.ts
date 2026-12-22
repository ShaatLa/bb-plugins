import type { TaskThread } from "../shared/contract";
import type { SessionRole } from "../shared/session-roles";

export type RoleAvailability = "live" | "unavailable" | "unknown";

export const rolelessLabel = (availability: RoleAvailability = "unknown") =>
  availability === "live" ? "No role assigned" : availability === "unavailable" ? "No role · unavailable" : "No role · availability unknown";

export const rolelessSummary = (count: number) => count === 1 ? "1 live session needs a role" : `${count} live sessions need a role`;

const correction = "The current lead can correct roles with work_board_set_card_session_role and the target thread ID. The configured manager needs a one-use work_board_authorize_session_role_change grant for the existing manager command. The owner uses the role picker on the card.";
const verify = "Fill a role only after verifying the session is live, or ask it to set its own role. Detach a dead attachment if your current detach permissions allow it.";

export function createRoleGuidance(limit = 4096, ttl = 86_400_000, now = Date.now) {
  const reads = new Map<string, { fingerprint: string; at: number }>();
  return (input: {
    projectId: string; taskId: string; key: string; caller: string;
    link?: TaskThread; retired: boolean; hasLead: boolean; manager: boolean;
    roles: readonly SessionRole[]; instructions?: string | null; availability: RoleAvailability; force?: boolean;
  }) => {
    const { link, retired, roles, availability } = input;
    const role = roles.find((entry) => entry.key === link?.role);
    const activeLead = link?.role === "lead" && !link.historicalLead;
    const name = retired ? "Former lead (retired)" : !link ? "Not attached" : !link.role ? rolelessLabel(availability)
      : `${link.role === "lead" ? (activeLead ? "Active lead" : "Former lead") : role?.label ?? link.role} (${link.role}${role ? "" : ", removed"})`;
    const state = link?.role && availability !== "live" ? ` · ${availability === "unknown" ? "availability unknown" : "unavailable"}` : "";
    const line = `Your role on ${input.key}: ${name}${state}`;
    const key = JSON.stringify([input.projectId, input.taskId, input.caller]);
    const fingerprint = JSON.stringify([retired, Boolean(link), link?.role, link?.historicalLead, role?.label, input.instructions, input.hasLead, input.manager, roles.map((entry) => entry.key)]);
    const at = now();
    const previous = reads.get(key);
    const repeat = previous?.fingerprint === fingerprint && at - previous.at < ttl;
    reads.delete(key);
    reads.set(key, repeat && !input.force ? previous : { fingerprint, at });
    if (reads.size > limit) reads.delete(reads.keys().next().value!);
    if (repeat && !input.force) return line;
    const parts = [line, `Check your role with bb work-board preflight ${input.key} when your brief includes the description. Use bb work-board show ${input.key} --brief --role-guidance for project role guidance, or show --brief for the description.`];
    if (!link) parts.push("Verify that the session is attached to this card.");
    if (link && !link.role && availability === "live") {
      const assignable = roles.filter(({key}) => key !== "lead" || !input.hasLead).map(({key}) => key);
      if (assignable.length) parts.push(`Fill your empty role with work_board_set_card_session_role using key ${input.key} and an available role key (${assignable.join(", ")}). Omit threadId.`);
    }
    if (activeLead || input.manager) parts.push(`Review sessions needing a role with bb work-board threads ${input.key}. ${verify}`);
    parts.push(correction);
    if (input.instructions) parts.push(`Project role guidance:\n${input.instructions}`);
    return parts.join("\n");
  };
}
