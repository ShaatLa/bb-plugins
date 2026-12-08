import { useEffect, useReducer, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { DEFAULT_SESSION_ROLES, MAX_SESSION_ROLES, reorderRoles, roleKeySchema, sessionRoleSchema, type SessionRole } from "../shared/session-roles.js";
import { sessionRoleInstructionsSchema } from "../shared/project-settings";
import { errorMessage } from "../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { NOT_SAVED, SettingsCard, useSaveStatus } from "./settings-card.js";

const sameRoles = (a: readonly SessionRole[], b: readonly SessionRole[]) => JSON.stringify(a) === JSON.stringify(b);

type Catalog = { roles: SessionRole[]; revision: number };
type Failure = { message: string; keys: string[]; list: boolean };

/** The keys of `now` that differ from `base`: added, relabeled or in another place among the roles both lists have. */
function changedKeys(base: SessionRole[], now: SessionRole[]) {
  const order = (list: SessionRole[], other: SessionRole[]) => list.map((role) => role.key).filter((key) => other.some((role) => role.key === key));
  const had = order(base, now);
  const has = order(now, base);
  return now.filter((role) => { const old = base.find((entry) => entry.key === role.key); return !old || old.label !== role.label || had.indexOf(role.key) !== has.indexOf(role.key); }).map((role) => role.key);
}

/**
 * The project's session roles: the roles a session can hold on a card. Keys are stable and never edited, a label can change, and removing a
 * role retires it for new assignments without touching the sessions that hold it. The owner edits here and every change saves itself; the project's manager uses the CLI or RPC.
 */
export function SessionRolesSettings(props: { projectId: string; instructions: string; onSaved?: () => void }) {
  return <RolesSettings key={props.projectId} {...props} />; // a project switch starts from a clean slate: drafts, queued writes, errors
}

function RolesSettings({ projectId, instructions, onSaved }: { projectId: string; instructions: string; onSaved?: () => void }) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getSessionRoles", { projectId }), ["projects:changed"], [projectId]);
  const saving = useSaveStatus();
  const [instructionDraft, setInstructionDraft] = useState<{ value: string; base: string } | null>(null);
  const [instructionSaving, setInstructionSaving] = useState(false);
  const instructionBusy = useRef(false);
  const saveRef = useRef<() => Promise<void>>(async () => {});
  const instructionText = instructionDraft?.value ?? instructions;
  const instructionError = !sessionRoleInstructionsSchema.safeParse(instructionText).success;
  const instructionsMoved = instructionDraft != null && instructionDraft.base !== instructions;
  // The guidance has no revision check of its own, so it keeps its one-field contract: saved on blur, never over a change seen elsewhere.
  const saveInstructions = async () => {
    if (instructionBusy.current || !instructionDraft || instructionError || instructionsMoved || instructionText === instructions) return;
    instructionBusy.current = true;
    setInstructionSaving(true);
    try {
      await saving.track(async () => {
        await rpc.call("updateProject", { projectId, sessionRoleInstructions: instructionText });
        setInstructionDraft(null);
        onSaved?.();
      }, () => { saving.forget("role instructions"); void saveRef.current(); }, "role instructions"); // a Retry saves the current draft, behind the same guards
    } finally { instructionBusy.current = false; setInstructionSaving(false); }
  };
  saveRef.current = saveInstructions;
  // One write of the whole catalog is in flight at a time. Every action updates `local` at once, so two actions before a render build on each other,
  // and the next write carries the latest `local` with the revision the last answer confirmed. After a refusal nothing is written until a fresh read.
  const [tick, render] = useReducer((count: number) => count + 1, 0);
  const s = useRef({ confirmed: null as Catalog | null, local: [] as SessionRole[], busy: false, blocked: false, reloading: false, readError: null as string | null, failure: null as Failure | null, reset: false,
    drafts: new Map<string, { value: string; base: string }>(), labelErrors: new Map<string, string>() }).current;
  const [newKey, setNewKey] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  // An idle editor follows the stored catalog, never back to an older revision than the one it confirmed; a write in flight or a refusal is not overwritten.
  const prune = (keys: readonly SessionRole[]) => { // a draft or error of a role that is gone must not come back with a re-added key
    for (const map of [s.drafts, s.labelErrors]) for (const key of [...map.keys()]) if (!keys.some((role) => role.key === key)) map.delete(key);
  };
  useEffect(() => {
    const data = query.data;
    if (!data || s.busy || s.blocked || (s.confirmed && (data.revision < s.confirmed.revision || (data.revision === s.confirmed.revision && sameRoles(data.roles, s.confirmed.roles))))) return;
    s.confirmed = { roles: data.roles, revision: data.revision };
    s.local = data.roles;
    prune(data.roles);
    render();
  }, [query.data, tick]);
  const reload = async () => {
    if (s.reloading || (s.busy && !s.blocked)) return; // never over a write that is in flight
    s.reloading = true;
    render();
    try {
      const fresh = await rpc.call("getSessionRoles", { projectId });
      s.confirmed = { roles: fresh.roles, revision: fresh.revision };
      s.local = fresh.roles;
      s.blocked = false; s.readError = null; s.drafts.clear(); s.labelErrors.clear();
    } catch (error) { s.readError = errorMessage(error); }
    s.reloading = false;
    render();
  };
  const fail = (error: unknown) => {
    const base = s.confirmed?.roles ?? [];
    s.blocked = true;
    s.failure = { message: `Not saved: ${errorMessage(error)}. Repeat the change after the roles reload.`, keys: changedKeys(base, s.local), list: s.reset || base.some((role) => !s.local.some((entry) => entry.key === role.key)) };
    void reload();
  };
  const pump = async () => {
    if (s.busy || s.blocked) return;
    s.busy = true;
    render();
    try {
      while (s.confirmed && !s.blocked && !sameRoles(s.local, s.confirmed.roles)) {
        const sent = s.local;
        const expectedRevision = s.confirmed.revision;
        const saved = await saving.track(async () => {
          try {
            const next = await rpc.call("updateSessionRoles", { projectId, roles: sent, expectedRevision });
            s.confirmed = { roles: next.roles, revision: next.revision };
            if (s.local === sent) s.local = next.roles;
          } catch (error) { fail(error); return NOT_SAVED; } // a refusal is shown at its rows, not as a header Failed with a Retry that could write over the winner
        }, undefined, "roles");
        if (!saved) break;
      }
    } finally { s.busy = false; render(); }
  };
  const apply = (next: SessionRole[], reset = false) => {
    if (!s.confirmed || s.blocked) return false;
    s.local = next; s.failure = null; s.reset = reset;
    if (reset) { s.drafts.clear(); s.labelErrors.clear(); } else prune(next);
    render();
    void pump();
    return true;
  };
  const roles = s.local;
  const locked = !s.confirmed || s.blocked;
  const keyError = newKey && !roleKeySchema.safeParse(newKey).success ? "Use 1-32 lowercase letters, digits or hyphens, starting with a letter" : roles.some((role) => role.key === newKey) ? "That key already exists" : null;
  // A rename is a draft of its row until blur or Enter; it starts from the label it saw, so a change of that row elsewhere is never overwritten unseen.
  const commitLabel = (key: string) => {
    const draft = s.drafts.get(key);
    const role = s.local.find((entry) => entry.key === key); // handlers read `s.local`, never the rendered `roles`: two before a render must build on each other
    if (!draft || !role || s.blocked) return;
    const label = sessionRoleSchema.shape.label.safeParse(draft.value);
    if (role.label !== draft.base) { s.drafts.delete(key); s.labelErrors.set(key, "This role changed elsewhere; its current label is shown. Repeat the rename if you still want it."); render(); return; }
    if (!label.success) { s.labelErrors.set(key, "Use a label of 1-64 characters."); render(); return; }
    s.drafts.delete(key); s.labelErrors.delete(key);
    if (label.data === role.label) render();
    else apply(s.local.map((entry) => (entry.key === key ? { ...entry, label: label.data } : entry)));
  };
  // Drag and drop and Alt+Arrow both come here: `to` is the final index of the role. Rows are found by key, so the list stays the one source of order.
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ key: string; edge: "top" | "bottom" } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const refocus = useRef<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const moveTo = (key: string, slot: number) => {
    const next = reorderRoles(s.local, key, slot);
    if (next === s.local || !apply(next)) return false;
    setAnnouncement(`${key} moved to position ${next.findIndex((role) => role.key === key) + 1} of ${next.length}`);
    return true;
  };
  // A keyboard move re-inserts the row, which drops focus: put it back on the same handle once the new order is rendered.
  useEffect(() => {
    const key = refocus.current;
    refocus.current = null;
    if (key) Array.from(list.current?.querySelectorAll<HTMLElement>("[data-role-handle]") ?? []).find((node) => node.dataset.roleHandle === key)?.focus();
  }, [roles]);
  const failure = s.failure;
  const listFailure = failure && (failure.list || failure.keys.length === 0 || failure.keys.some((key) => !roles.some((role) => role.key === key))) ? failure.message : null;
  return (
    <SettingsCard title="Session roles" description="The roles a session can hold on a card."
      save={saving.status}
      details={<p>A card has one current lead; any other role can be held by several sessions at once (several critics or scouts, for example). Each session holds one role. A session can fill its own empty role, and the current lead can assign, change or clear any card role. Removing a role only stops new assignments: sessions that hold it keep it, marked as removed, until the current lead, manager or owner corrects them, and adding the key back makes them current again. The manager session changes this list from the CLI (<code>config set sessionRoles</code>) with an authorization. Drag the handle to reorder the roles, or press Alt+Up or Alt+Down on it. Every change, including the order, is saved as you make it.</p>}
      actions={<>
        <Button size="sm" variant="outline" className="h-7" disabled={locked || sameRoles(roles, DEFAULT_SESSION_ROLES)} onClick={() => setConfirmReset(true)}>Restore defaults</Button>
        {s.blocked || (query.error && !s.confirmed) ? <Button size="sm" variant="outline" className="h-7" disabled={s.reloading} onClick={() => void reload()}>Reload roles</Button> : null}
      </>}>
      {query.error && !s.confirmed ? <p className="text-xs text-destructive">{query.error}</p> : null}
      {s.readError ? <p role="alert" className="text-xs text-destructive">Could not reload the roles: {s.readError}</p> : null}
      {listFailure ? <p role="alert" className="text-xs text-destructive">{listFailure}</p> : null}
      {confirmReset ? (
        <div role="group" aria-label="Restore default roles" className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
          <span>Restore the default roles? This replaces the whole list and its order.</span>
          <Button size="sm" className="h-7" disabled={locked} onClick={() => { setConfirmReset(false); apply(DEFAULT_SESSION_ROLES.map((role) => ({ ...role })), true); }}>Replace roles</Button>
          <Button size="sm" variant="outline" className="h-7" onClick={() => setConfirmReset(false)}>Cancel</Button>
        </div>
      ) : null}
      <p className="sr-only" role="status">{announcement}</p>
      <ul ref={list} aria-label="Session roles" className="divide-y divide-border rounded-lg border border-border"
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null); }}>
        {roles.length === 0 ? <li className="px-3 py-2 text-xs text-muted-foreground">No roles: sessions cannot be given a role until you add one.</li> : null}
        {roles.map((role) => {
          const isDragging = drag === role.key;
          const dropEdge = over?.key === role.key && drag ? over.edge : null;
          const dragState = isDragging ? "dragging" : dropEdge === "top" ? "drop-before" : dropEdge === "bottom" ? "drop-after" : undefined;
          const rowError = s.labelErrors.get(role.key) ?? (failure?.keys.includes(role.key) ? (listFailure ? "This change was not saved." : failure.message) : null);
          return (
          <li key={role.key} data-state={dragState} className={cn("relative flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs", isDragging && "opacity-50")}
            onDragOver={(event) => {
              if (!drag || drag === role.key) { setOver(null); return; }
              event.preventDefault();
              const box = event.currentTarget.getBoundingClientRect();
              setOver({ key: role.key, edge: event.clientY < box.top + box.height / 2 ? "top" : "bottom" });
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (drag && over?.key === role.key) moveTo(drag, s.local.findIndex((entry) => entry.key === role.key) + (over.edge === "top" ? 0 : 1));
              setDrag(null); setOver(null);
            }}>
            {dropEdge ? <span aria-hidden className={cn("pointer-events-none absolute inset-x-0 h-0.5 bg-primary", dropEdge === "top" ? "-top-px" : "-bottom-px")} /> : null}
            <button type="button" draggable={!locked} disabled={locked} data-role-handle={role.key} aria-label={`Move ${role.key} (Alt+Up or Alt+Down)`} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              className="grid size-7 shrink-0 cursor-grab place-items-center rounded text-muted-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
              onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", role.key); setDrag(role.key); }}
              onDragEnd={() => { setDrag(null); setOver(null); }}
              onKeyDown={(event) => {
                if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                const up = event.key === "ArrowUp";
                const at = s.local.findIndex((entry) => entry.key === role.key);
                if (moveTo(role.key, up ? at - 1 : at + 2)) refocus.current = role.key;
                else setAnnouncement(`${role.key} is already ${up ? "first" : "last"}`);
              }}><svg aria-hidden="true" viewBox="0 0 12 16" className="size-3.5 fill-current"><circle cx="4" cy="3" r="1" /><circle cx="8" cy="3" r="1" /><circle cx="4" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="4" cy="13" r="1" /><circle cx="8" cy="13" r="1" /></svg></button>
            <code className="w-28 shrink-0 truncate text-muted-foreground" title={role.key}>{role.key}</code>
            <Input aria-label={`Label of ${role.key}`} className="h-7 min-w-0 flex-1" maxLength={64} value={s.drafts.get(role.key)?.value ?? role.label} disabled={locked}
              aria-invalid={rowError ? true : undefined} aria-describedby={rowError ? `role-error-${role.key}` : undefined}
              onChange={(event) => { s.drafts.set(role.key, { value: event.target.value, base: s.drafts.get(role.key)?.base ?? role.label }); s.labelErrors.delete(role.key); render(); }}
              onBlur={() => commitLabel(role.key)} onKeyDown={(event) => { if (event.key === "Enter") commitLabel(role.key); }} />
            <Button size="icon" variant="ghost" className="size-7" aria-label={`Remove ${role.key}`} disabled={locked} onClick={() => apply(s.local.filter((entry) => entry.key !== role.key))}><Icon name="Trash2" className="size-3.5" /></Button>
            {rowError ? <p id={`role-error-${role.key}`} role="alert" className="basis-full pl-9 text-destructive">{rowError}</p> : null}
          </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-start gap-2 text-xs">
        <Input aria-label="New role key" className="h-7 w-32" placeholder="key" maxLength={32} value={newKey} onChange={(event) => setNewKey(event.target.value)} />
        <Input aria-label="New role label" className="h-7 w-44" placeholder="Label" maxLength={64} value={newLabel} onChange={(event) => setNewLabel(event.target.value)} />
        <Button size="sm" variant="outline" className="h-7" disabled={locked || !newKey || !newLabel.trim() || keyError !== null || roles.length >= MAX_SESSION_ROLES}
          onClick={() => { if (s.local.length < MAX_SESSION_ROLES && !s.local.some((role) => role.key === newKey) && apply([...s.local, { key: newKey, label: newLabel.trim() }])) { setNewKey(""); setNewLabel(""); } }}>Add role</Button>
        {keyError ? <span role="alert" className="text-destructive">{keyError}</span> : null}
      </div>
      <div className="space-y-2 border-t border-border pt-3">
        <label className="block text-xs" htmlFor={`role-instructions-${projectId}`}>Project role guidance</label>
        <p className="text-xs text-muted-foreground">Optional guidance shown with card roles (1,000 UTF-8 bytes).</p>
        <textarea id={`role-instructions-${projectId}`} rows={3} className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
          value={instructionText} readOnly={instructionSaving} onBlur={() => void saveInstructions()} onChange={(event) => setInstructionDraft({ value: event.target.value, base: instructionDraft?.base ?? instructions })} />
        {instructionError ? <p role="alert" className="text-xs text-destructive">Use at most 1,000 UTF-8 bytes.</p> : null}
        {instructionsMoved ? <p className="text-xs">Guidance changed elsewhere. Reload before saving.</p> : null}
        {instructionsMoved ? <Button size="sm" variant="outline" onClick={() => { setInstructionDraft(null); saving.forget("role instructions"); }}>Reload guidance</Button> : null}
      </div>
    </SettingsCard>
  );
}
