import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTasksQuery, useTasksRpc } from "../shell/data";
import { errorMessage } from "../shared/errors";
import { SettingsCard } from "./settings-card";

/** Preparation does not activate a catalog or change the current limit. */
export function TypePreparationSettings({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const current = useTasksQuery((client) => client.call("getActiveCardLimit", { projectId }), ["projects:changed", "tasks:changed"], [projectId]);
  const handoff = useTasksQuery((client) => client.call("getTypePreparation", { projectId }), ["projects:changed", "tasks:changed"], [projectId]);
  const [draft, setDraft] = useState<{ projectId: string; name: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const data = current.data, prep = handoff.data?.preparation;
  const name = draft?.projectId === projectId ? draft.name : prep?.name ?? "";
  const stale = prep && data && (prep.legacyRevision !== data.revision || prep.legacyLimit !== data.limit || data.processCards.length > 0);
  const save = async () => {
    if (!data || !handoff.data || !confirmed) return;
    setBusy(true); setMessage(null);
    try {
      await rpc.call("saveTypePreparation", { projectId, name, expectedLegacyRevision: data.revision, expectedPreparationRevision: prep?.revision ?? 0, confirmSoleDefault: true });
      setDraft(null); setConfirmed(false); await Promise.all([current.refresh(), handoff.refresh()]);
      setMessage("Preparation saved. The current limit still applies.");
    } catch (error) { setMessage(errorMessage(error)); await Promise.all([current.refresh(), handoff.refresh()]); }
    finally { setBusy(false); }
  };
  return <SettingsCard title="Card types — preparation" description="Prepare the first type for an upgrade.">
    {!data || !handoff.data ? <p className="text-xs">{current.error ?? handoff.error ?? "Loading…"}</p> : <div className="space-y-2 text-xs">
      <p>Current limit: {data.limit ?? "Off"} · revision {data.revision} · occupancy {data.count}{data.verified ? "" : " (host read incomplete)"} · legacy exemptions {data.processCards.length}</p>
      <p>Open launch receipts: {handoff.data.receipts.length}</p>
      {handoff.data.receipts.length ? <ul aria-label="Open launch receipts">{handoff.data.receipts.map((item) => <li key={`${item.kind}:${item.id}`}>{item.kind} · {item.id} · {item.taskId} · {item.state}</li>)}</ul> : null}
      {prep ? <p>Prepared: {prep.name} · ID {prep.typeId} · limit {prep.legacyLimit ?? "Off"} · limit revision {prep.legacyRevision} · preparation revision {prep.revision}{stale ? " · stale, prepare again" : ""}</p> : <p>No type prepared.</p>}
      {data.processCards.length ? <p role="alert">Existing process-card exemptions need separately approved handling before preparation.</p> : null}
      <Input aria-label="First card type name" value={name} onChange={(event) => { setDraft({ projectId, name: event.target.value }); setConfirmed(false); }} placeholder="Type name" />
      <label className="flex items-center gap-2"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />Use this as the sole default type at the later upgrade.</label>
      <Button size="sm" disabled={busy || !confirmed || !name.trim() || data.processCards.length > 0} onClick={() => void save()}>Save preparation</Button>
      {message ? <p role="status">{message}</p> : null}
    </div>}
  </SettingsCard>;
}
