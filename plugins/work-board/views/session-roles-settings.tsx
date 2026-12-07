import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { DEFAULT_SESSION_ROLES, MAX_SESSION_ROLES, reorderRoles, roleKeySchema, type SessionRole } from "../shared/session-roles.js";
import { sessionRoleInstructionsSchema } from "../shared/project-settings";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { SettingsCard, useSaveStatus } from "./settings-card.js";

const sameRoles = (a: readonly SessionRole[], b: readonly SessionRole[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The project's session roles: the roles a session can hold on a card. Keys are stable and never edited, a label can change, and removing a
 * role retires it for new assignments without touching the sessions that hold it. The owner saves here; the project's manager uses the CLI or RPC.
 */
export function SessionRolesSettings({ projectId, instructions, onSaved }: { projectId: string; instructions: string; onSaved?: () => void }) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getSessionRoles", { projectId }), ["projects:changed"], [projectId]);
  const saving = useSaveStatus();
  const [instructionDraft, setInstructionDraft] = useState<{ value: string; base: string } | null>(null);
  const instructionText = instructionDraft?.value ?? instructions;
  const instructionError = !sessionRoleInstructionsSchema.safeParse(instructionText).success;
  const instructionsMoved = instructionDraft != null && instructionDraft.base !== instructions;
  const saveInstructions = () => saving.track(async () => {
    await rpc.call("updateProject", { projectId, sessionRoleInstructions: instructionText });
    setInstructionDraft(null);
    onSaved?.();
  }, undefined, "role instructions");
  // The catalog as it was loaded (`base`, at `revision`) and the owner's edits of it: a save is checked against that revision, never a newer one.
  const [draft, setDraft] = useState<{ roles: SessionRole[]; base: SessionRole[]; revision: number } | null>(null);
  const [newKey, setNewKey] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const stored = query.data;
  const dirty = draft !== null;
  // A clean form follows the stored catalog. A dirty draft keeps the revision the owner edited.
  const behind = stored !== undefined && draft !== null && stored.revision !== draft.revision;
  const reload = () => { setDraft(null); query.refresh(); };
  const roles = draft?.roles ?? stored?.roles ?? [];
  const keyError = newKey && !roleKeySchema.safeParse(newKey).success ? "Use 1-32 lowercase letters, digits or hyphens, starting with a letter" : roles.some((role) => role.key === newKey) ? "That key already exists" : null;
  const edit = (next: SessionRole[]) => {
    const base = draft?.base ?? stored?.roles;
    const revision = draft?.revision ?? stored?.revision;
    if (base === undefined || revision === undefined) return;
    setDraft(sameRoles(next, base) ? null : { roles: next, base, revision });
  };
  // Drag and drop and Alt+Arrow both come here: `to` is the final index of the role. Rows are found by key, so the draft stays the one source of order.
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ key: string; edge: "top" | "bottom" } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const refocus = useRef<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const moveTo = (key: string, slot: number) => {
    const next = reorderRoles(roles, key, slot);
    if (next === roles) return false;
    edit(next);
    setAnnouncement(`${key} moved to position ${next.findIndex((role) => role.key === key) + 1} of ${next.length}`);
    return true;
  };
  // A keyboard move re-inserts the row, which drops focus: put it back on the same handle once the new order is rendered.
  useEffect(() => {
    const key = refocus.current;
    refocus.current = null;
    if (key) Array.from(list.current?.querySelectorAll<HTMLElement>("[data-role-handle]") ?? []).find((node) => node.dataset.roleHandle === key)?.focus();
  }, [roles]);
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
      details={<p>A card has one current lead; any other role can be held by several sessions at once (several critics or scouts, for example). Each session holds one role. A session can fill its own empty role, and the current lead can assign, change or clear any card role. Removing a role only stops new assignments: sessions that hold it keep it, marked as removed, until the current lead, manager or owner corrects them, and adding the key back makes them current again. The manager session changes this list from the CLI (<code>config set sessionRoles</code>) with an authorization. Drag the handle to reorder the roles, or press Alt+Up or Alt+Down on it; Save roles stores the order.</p>}
      actions={<>
        <Button size="sm" variant="outline" className="h-7" disabled={saving.busy || !stored || sameRoles(roles, DEFAULT_SESSION_ROLES)} onClick={() => edit(DEFAULT_SESSION_ROLES.map((role) => ({ ...role })))}>Restore defaults</Button>
        <Button size="sm" variant="outline" className="h-7" disabled={saving.busy || !stored || (!dirty && !behind)} onClick={reload}>{dirty ? "Discard edits and reload" : "Reload roles"}</Button>
        <Button size="sm" className="h-7" disabled={saving.busy || !dirty || behind} onClick={save}>Save roles</Button>
      </>}>
      {query.error && !stored ? <p className="text-xs text-destructive">{query.error}</p> : null}
      {behind && dirty ? <p role="status" className="text-xs text-amber-600">The roles were changed elsewhere since you opened them. Your edits are kept here, but saving is paused: reload to take the current roles (this discards your edits).</p> : null}
      <p className="sr-only" role="status">{announcement}</p>
      <ul ref={list} aria-label="Session roles" className="divide-y divide-border rounded-lg border border-border"
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null); }}>
        {roles.length === 0 ? <li className="px-3 py-2 text-xs text-muted-foreground">No roles: sessions cannot be given a role until you add one.</li> : null}
        {roles.map((role, index) => {
          const isDragging = drag === role.key;
          const dropEdge = over?.key === role.key && drag ? over.edge : null;
          const dragState = isDragging ? "dragging" : dropEdge === "top" ? "drop-before" : dropEdge === "bottom" ? "drop-after" : undefined;
          return (
          <li key={role.key} data-state={dragState} className={cn("relative flex items-center gap-2 px-3 py-1.5 text-xs", isDragging && "opacity-50")}
            onDragOver={(event) => {
              if (!drag || drag === role.key) { setOver(null); return; }
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setOver({ key: role.key, edge: event.clientY < box.top + box.height / 2 ? "top" : "bottom" });
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (drag && over?.key === role.key) moveTo(drag, index + (over.edge === "top" ? 0 : 1));
              setDrag(null); setOver(null);
            }}>
            {dropEdge ? <span aria-hidden className={cn("pointer-events-none absolute inset-x-0 h-0.5 bg-primary", dropEdge === "top" ? "-top-px" : "-bottom-px")} /> : null}
            <button type="button" draggable data-role-handle={role.key} aria-label={`Move ${role.key} (Alt+Up or Alt+Down)`} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              className="grid size-7 shrink-0 cursor-grab place-items-center rounded text-muted-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
              onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", role.key); setDrag(role.key); }}
              onDragEnd={() => { setDrag(null); setOver(null); }}
              onKeyDown={(event) => {
                if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                const up = event.key === "ArrowUp";
                if (moveTo(role.key, up ? index - 1 : index + 2)) refocus.current = role.key;
                else setAnnouncement(`${role.key} is already ${up ? "first" : "last"}`);
              }}><svg aria-hidden="true" viewBox="0 0 12 16" className="size-3.5 fill-current"><circle cx="4" cy="3" r="1" /><circle cx="8" cy="3" r="1" /><circle cx="4" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="4" cy="13" r="1" /><circle cx="8" cy="13" r="1" /></svg></button>
            <code className="w-28 shrink-0 truncate text-muted-foreground" title={role.key}>{role.key}</code>
            <Input aria-label={`Label of ${role.key}`} className="h-7 min-w-0 flex-1" maxLength={64} value={role.label}
              onChange={(event) => edit(roles.map((entry) => (entry.key === role.key ? { ...entry, label: event.target.value } : entry)))} />
            <Button size="icon" variant="ghost" className="size-7" aria-label={`Remove ${role.key}`} onClick={() => edit(roles.filter((entry) => entry.key !== role.key))}><Icon name="Trash2" className="size-3.5" /></Button>
          </li>
          );
        })}
      </ul>
      {roles.some((role) => !role.label.trim()) ? <p className="text-xs text-destructive">Every role needs a label.</p> : null}
      <div className="flex flex-wrap items-start gap-2 text-xs">
        <Input aria-label="New role key" className="h-7 w-32" placeholder="key" maxLength={32} value={newKey} onChange={(event) => setNewKey(event.target.value)} />
        <Input aria-label="New role label" className="h-7 w-44" placeholder="Label" maxLength={64} value={newLabel} onChange={(event) => setNewLabel(event.target.value)} />
        <Button size="sm" variant="outline" className="h-7" disabled={!stored || !newKey || !newLabel.trim() || keyError !== null || roles.length >= MAX_SESSION_ROLES}
          onClick={() => { edit([...roles, { key: newKey, label: newLabel.trim() }]); setNewKey(""); setNewLabel(""); }}>Add role</Button>
        {keyError ? <span role="alert" className="text-destructive">{keyError}</span> : null}
      </div>
      <div className="space-y-2 border-t border-border pt-3">
        <label className="block text-xs" htmlFor={`role-instructions-${projectId}`}>Project role guidance</label>
        <p className="text-xs text-muted-foreground">Optional guidance shown with card roles (1,000 UTF-8 bytes).</p>
        <textarea id={`role-instructions-${projectId}`} rows={3} className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
          value={instructionText} disabled={saving.busy} onChange={(event) => setInstructionDraft({ value: event.target.value, base: instructionDraft?.base ?? instructions })} />
        {instructionError ? <p role="alert" className="text-xs text-destructive">Use at most 1,000 UTF-8 bytes.</p> : null}
        {instructionsMoved ? <p className="text-xs">Guidance changed elsewhere. Reload before saving.</p> : null}
        {instructionsMoved ? <Button size="sm" variant="outline" onClick={() => setInstructionDraft(null)}>Reload guidance</Button> : null}
        <Button size="sm" disabled={saving.busy || instructionError || instructionsMoved || instructionText === instructions} onClick={saveInstructions}>Save role guidance</Button>
      </div>
    </SettingsCard>
  );
}
