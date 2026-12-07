import { useState } from "react";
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
  const [readerReadyFor, setReaderReadyFor] = useState<string | null>(null);
  const usesPairs = query.data?.protocol === 2;
  const readiness = query.data?.readiness;
  const activate = () => void saving.track(async () => {
    await rpc.call("activateStaffingV2", { projectId, archiveV39Ready: true });
    setReaderReadyFor(null);
    query.refresh();
    onSaved?.();
  }, undefined, "staffing-version");
  const enabled = query.data?.enabled === true;
  const change = (on: boolean) => void saving.track(async () => {
    await rpc.call("updateStaffingSetting", { projectId, enabled: on });
    query.refresh();
    onSaved?.();
  }, undefined, "staffing");
  return (
    <SettingsCard title="Staffing" description={usesPairs ? "Strength and effort for each launch role." : "Profiles for a card's roles, agreed by lead and planner."} save={saving.status}>
      <SwitchRow label={usesPairs ? "Start sessions from agreed strength and effort" : "Start sessions from agreed profiles"} checked={enabled} disabled={query.data === undefined || saving.busy || (!enabled && readiness !== undefined && readiness !== "ready")}
        onChange={change}
        hint={usesPairs ? "Lead and planner agree on one pair per role." : "Lead and planner pick a catalog profile per role; agreed roles start."}
        details={<>
          <p>With this on, after a plan is approved the lead declares the roles the card needs (executor, designer, QA). The lead and the planner each propose {usesPairs ? "a strength and effort pair" : "a profile"} from Spawn Gate's catalog with a short reason. Equal proposals agree; otherwise the lead decides.</p>
          <p>Once a role is agreed and every existing gate allows it (the critic's plan approval, your Approve when that is on, dependencies and the start queue), Work Board starts the session through Spawn Gate under the lead. The whole round is on the card's Staffing tab. Off by default; with it off, starts work as before.</p>
        </>} />
      {readiness && <p className="text-xs text-muted-foreground" role="status">Spawn Gate catalog: {readiness}</p>}
      {query.data?.choices?.length ? (
        <ul className="text-xs text-muted-foreground" aria-label="Available staffing selections">
          {query.data.choices.map(({ role, strength, efforts }) => (
            <li key={`${role}:${strength}`}>{role} · {strength} · {efforts.join(", ")}</li>
          ))}
        </ul>
      ) : null}
      {query.data?.protocol === 1 && (
        <details className="text-xs">
          <summary className="cursor-pointer">Switch this tracker to strength and effort</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={readerReadyFor === projectId}
                onChange={(event) => setReaderReadyFor(event.currentTarget.checked ? projectId : null)} />
              The archive reader supports Work Board v39
            </label>
            <button type="button" className="underline disabled:opacity-50" onClick={activate}
              disabled={readerReadyFor !== projectId || saving.busy}>Activate staffing v2</button>
          </div>
        </details>
      )}
    </SettingsCard>
  );
}
