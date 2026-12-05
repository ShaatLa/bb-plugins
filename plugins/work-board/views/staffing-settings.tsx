import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { SettingsCard, SwitchRow, useSaveStatus } from "./settings-card.js";

/**
 * The owner's opt-in for staffing: lead and planner agree each launch role's profile from Spawn Gate's catalog, then the session starts by itself.
 * Off by default. Turning it on is refused while Spawn Gate lacks the staffing contract, or while planning is off.
 */
export function StaffingSettings({ projectId, onSaved }: { projectId: string; onSaved?: () => void }) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getStaffingSetting", { projectId }), ["projects:changed"], [projectId]);
  const saving = useSaveStatus();
  const enabled = query.data?.enabled === true;
  const change = (on: boolean) => void saving.track(async () => {
    await rpc.call("updateStaffingSetting", { projectId, enabled: on });
    query.refresh();
    onSaved?.();
  }, undefined, "staffing");
  return (
    <SettingsCard title="Staffing" description="Profiles for a card's roles, agreed by lead and planner." save={saving.status}>
      <SwitchRow label="Start sessions from agreed profiles" checked={enabled} disabled={query.data === undefined || saving.busy}
        onChange={change}
        hint="Lead and planner pick a catalog profile per role; agreed roles start."
        details={<>
          <p>With this on, after a plan is approved the lead declares the roles the card needs (executor, designer, QA). The lead and the planner each propose a profile from Spawn Gate's catalog with a short reason. Equal proposals agree; otherwise the lead decides.</p>
          <p>Once a role is agreed and every existing gate allows it (the critic's plan approval, your Approve when that is on, dependencies and the start queue), Work Board starts the session through Spawn Gate under the lead. The whole round is on the card's Staffing tab. Off by default; with it off, starts work as before.</p>
        </>} />
    </SettingsCard>
  );
}
