export interface RotationTextInput {
  project: string;
  tracker: string;
  manager: string;
  environment: string;
  provider: string;
  method: "card" | "script" | "instruction" | null;
}

export function rotationInstruction(input: RotationTextInput): string {
  const { project, tracker, manager, environment, provider, method } = input;
  const successor = `Read the project's rules. Call work_board_claim_manager, then read bb work-board config get manager --project ${tracker}. If the claim is refused, do nothing else and end your turn. If it succeeds, follow the instructions returned by the tool.`;
  const gate = `bb agent-spawn-gate start --project ${project} --parent-thread ${manager} --`;
  const launch = method === "card"
    ? `Find your model's tier with bb agent-spawn-gate config get modelTiers --project ${project}. Replace <tier> and <effort> with your own values.\n${gate} --role manager --tier <tier> --effort <effort> --environment ${environment} --task "$(cat <<'EOF'\n<Write your handover here>\n\n${successor}\nEOF\n)"`
    : method === "script"
      ? `Launch as the project's rules describe. If the project's script has a manager role, you can use this command:\n${gate} --role manager\nSupply the remaining arguments required by the script.`
      : `bb thread spawn --project ${project} --parent-thread ${manager} --environment ${environment} --provider ${provider} --model <your model> --reasoning-level <yours> --prompt-file - <<'EOF'\n<Write your handover here>\n\n${successor}\nEOF`;
  return `Rotate the Work Board manager for ${tracker}. Write the handover in the successor's task text, only information not already on cards; do not keep the handover anywhere but in that task text. Paste this ready block unchanged:\n\n${successor}\n\nLaunch the successor in your folder and on your model:\n\n${launch}\n\nAfter launch, take no new work and do not archive yourself. End your turn. To decline, start nothing, give the reason in your last reply and end your turn.`;
}

export function successorInstruction(tracker: string, oldManager: string, successor: string, reports: string[]): string {
  return `Your session is now the Work Board manager. The owner can revert the assignment in Settings.\n\nRead back bb work-board config get manager --project ${tracker}. Take over from ${oldManager}:\n- List children with bb thread list --parent-thread ${oldManager} --include-hidden, then move each with bb thread update <child> --parent-thread ${successor}.\n- Read bb thread queue list ${oldManager}; take over each message, then delete it there.\n- List bb automation list --target-thread ${oldManager}; move each with bb automation update <id> --project <its project> --target-thread ${successor}.\n- Review unanswered card reports: ${reports.length ? reports.join(", ") : "none"}.\n- Take the old session's title and pin, and follow any rotation steps in the project's own rules.\n- Archive ${oldManager} only after it is idle, has no children and its queue is empty. Report to the owner.`;
}
