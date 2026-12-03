import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { DEFAULT_SESSION_ROLES, MAX_SESSION_ROLES, roleKeySchema, type SessionRole } from "../shared/session-roles.js";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { SettingsCard, useSaveStatus } from "./settings-card.js";

const sameRoles = (a: readonly SessionRole[], b: readonly SessionRole[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The project's session roles: the roles a session can hold on a card. Keys are stable and never edited, a label can change, and removing a
 * role retires it for new assignments without touching the sessions that hold it. The owner saves here; the project's manager uses the CLI or RPC.
 */
export function SessionRolesSettings({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getSessionRoles", { projectId }), ["projects:changed"], [projectId]);
  const saving = useSaveStatus();
  // The catalog as it was loaded (`base`, at `revision`) and the owner's edits of it: a save is checked against that revision, never a newer one.
  const [draft, setDraft] = useState<{ roles: SessionRole[]; base: SessionRole[]; revision: number } | null>(null);
  const [newKey, setNewKey] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const stored = query.data;
  const dirty = draft !== null && !sameRoles(draft.roles, draft.base);
  // The catalog moved since the draft was loaded (saved elsewhere, for instance by the manager).
  const behind = stored !== undefined && draft !== null && stored.revision !== draft.revision;
  // A catalog saved elsewhere replaces an untouched draft; a touched one keeps its edits until the owner chooses to reload.
  useEffect(() => { if (stored && (draft === null || (behind && !dirty))) setDraft({ roles: stored.roles, base: stored.roles, revision: stored.revision }); }, [stored, draft, behind, dirty]);
  const reload = () => { setDraft(null); query.refresh(); };
  const roles = draft?.roles ?? stored?.roles ?? [];
  const keyError = newKey && !roleKeySchema.safeParse(newKey).success ? "Use 1-32 lowercase letters, digits or hyphens, starting with a letter" : roles.some((role) => role.key === newKey) ? "That key already exists" : null;
  const edit = (next: SessionRole[]) => setDraft((current) => (current ? { ...current, roles: next } : current));
  const move = (index: number, by: -1 | 1) => { const next = [...roles]; const [role] = next.splice(index, 1); next.splice(index + by, 0, role!); edit(next); };
  const save = () => void saving.track(async () => {
    if (!stored || !draft) return;
    try { await rpc.call("updateSessionRoles", { projectId, roles: draft.roles, expectedRevision: draft.revision }); }
    catch (error) { query.refresh(); throw error; } // a refused save shows the catalog that won, beside the kept edits
    setDraft(null);
    query.refresh();
  }, undefined, "roles");
  return (
    <SettingsCard title="Session roles" description="The roles a session can hold on a card."
      save={saving.status}
      details={<p>Each attached session can hold one role on a card, and a card has at most one lead. Removing a role only stops new assignments: sessions that hold it keep it, marked as removed, until you or the manager correct them, and adding the key back makes them current again. The manager session changes this list from the CLI (<code>config set sessionRoles</code>) with an authorization.</p>}
      actions={<>
        <Button size="sm" variant="outline" className="h-7" disabled={saving.busy || !stored || sameRoles(roles, DEFAULT_SESSION_ROLES)} onClick={() => edit(DEFAULT_SESSION_ROLES.map((role) => ({ ...role })))}>Restore defaults</Button>
        <Button size="sm" variant="outline" className="h-7" disabled={saving.busy || !stored || (!dirty && !behind)} onClick={reload}>{dirty ? "Discard edits and reload" : "Reload roles"}</Button>
        <Button size="sm" className="h-7" disabled={saving.busy || !dirty || behind} onClick={save}>Save roles</Button>
      </>}>
      {query.error && !stored ? <p className="text-xs text-destructive">{query.error}</p> : null}
      {behind && dirty ? <p role="status" className="text-xs text-amber-600">The roles were changed elsewhere since you opened them. Your edits are kept here, but saving is paused: reload to take the current roles (this discards your edits).</p> : null}
      <ul aria-label="Session roles" className="divide-y divide-border rounded-lg border border-border">
        {roles.length === 0 ? <li className="px-3 py-2 text-xs text-muted-foreground">No roles: sessions cannot be given a role until you add one.</li> : null}
        {roles.map((role, index) => (
          <li key={role.key} className="flex items-center gap-2 px-3 py-1.5 text-xs">
            <code className="w-28 shrink-0 truncate text-muted-foreground" title={role.key}>{role.key}</code>
            <Input aria-label={`Label of ${role.key}`} className="h-7 min-w-0 flex-1" maxLength={64} value={role.label}
              onChange={(event) => edit(roles.map((entry) => (entry.key === role.key ? { ...entry, label: event.target.value } : entry)))} />
            <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${role.key} up`} disabled={index === 0} onClick={() => move(index, -1)}><Icon name="ChevronUp" className="size-3.5" /></Button>
            <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${role.key} down`} disabled={index === roles.length - 1} onClick={() => move(index, 1)}><Icon name="ChevronDown" className="size-3.5" /></Button>
            <Button size="icon" variant="ghost" className="size-7" aria-label={`Remove ${role.key}`} onClick={() => edit(roles.filter((entry) => entry.key !== role.key))}><Icon name="Trash2" className="size-3.5" /></Button>
          </li>
        ))}
      </ul>
      {roles.some((role) => !role.label.trim()) ? <p className="text-xs text-destructive">Every role needs a label.</p> : null}
      <div className="flex flex-wrap items-start gap-2 text-xs">
        <Input aria-label="New role key" className="h-7 w-32" placeholder="key" maxLength={32} value={newKey} onChange={(event) => setNewKey(event.target.value)} />
        <Input aria-label="New role label" className="h-7 w-44" placeholder="Label" maxLength={64} value={newLabel} onChange={(event) => setNewLabel(event.target.value)} />
        <Button size="sm" variant="outline" className="h-7" disabled={!newKey || !newLabel.trim() || keyError !== null || roles.length >= MAX_SESSION_ROLES}
          onClick={() => { edit([...roles, { key: newKey, label: newLabel.trim() }]); setNewKey(""); setNewLabel(""); }}>Add role</Button>
        {keyError ? <span role="alert" className="text-destructive">{keyError}</span> : null}
      </div>
    </SettingsCard>
  );
}
