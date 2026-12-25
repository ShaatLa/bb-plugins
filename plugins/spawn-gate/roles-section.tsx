import { useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { ListedRole, RoleList, rolesContract } from "./roles";
import { Button } from "./components/ui/button";
import { Dialog, DialogFooter } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection } from "./components/ui/settings-section";
import { Textarea } from "./components/ui/textarea";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const muted = "break-words text-xs text-muted-foreground";
const errorText = "break-words text-xs text-destructive";
const columns = "flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 @min-[36rem]/settings:grid @min-[36rem]/settings:grid-cols-[minmax(0,1.3fr)_minmax(0,1.4fr)_5rem_minmax(0,1.8fr)_auto] @min-[36rem]/settings:items-start @min-[36rem]/settings:gap-3";
const count = (value: number) => value.toLocaleString("en-US");
const when = (date: string) => new Date(date).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fileOf = (role: ListedRole) => role.file ?? `roles/${role.key}.md`;

type Open = { kind: "edit" | "delete"; role: ListedRole } | { kind: "add" };

function TextField({ value, onChange, room, readOnly }: { value: string; onChange?: (value: string) => void; room?: number; readOnly?: boolean }) {
  return <label className="block space-y-1">
    <span className="text-sm">Text</span>
    <Textarea aria-label="Text" rows={12} className="font-mono text-xs" value={value} readOnly={readOnly}
      onChange={event => onChange?.(event.target.value)} />
    <span className={`block ${room !== undefined && value.length > room ? errorText : muted}`}>
      {count(value.length)} characters{room !== undefined && ` of ${count(room)}`}
    </span>
  </label>;
}

/** Edits one role's text, or only shows it where roles cannot be changed here. */
function RoleDialog({ projectId, role, others, editable, onClose, onChanged }: {
  projectId: string; role: ListedRole; others: ListedRole[]; editable: boolean; onClose: () => void; onChanged: () => void;
}) {
  const rpc = useRpc<typeof rolesContract>();
  const [current, setCurrent] = useState<{ text: string; hash: string; room: number }>();
  const [versions, setVersions] = useState<{ commit: string; date: string; subject: string }[]>([]);
  const [version, setVersion] = useState("current");
  const [draft, setDraft] = useState("");
  // The version whose text the draft holds; it lags the selection until that text is read.
  const [shown, setShown] = useState("current");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const wanted = useRef("current");
  useEffect(() => {
    rpc.call("roles.read", { projectId, role: role.key }).then(
      answer => { setCurrent(answer); setDraft(answer.text); }, failure => setError(message(failure)));
    // The history only adds the choice of an earlier text, so its failure hides the choice.
    if (editable) rpc.call("roles.history", { projectId, role: role.key }).then(answer => setVersions(answer.versions.slice(1)), () => {});
  }, [rpc, projectId, role.key, editable]);
  const choose = (next: string) => {
    wanted.current = next;
    setVersion(next);
    setError("");
    const show = (text: string) => { setDraft(text); setShown(next); };
    if (next === "current") return show(current!.text);
    rpc.call("roles.read", { projectId, role: role.key, commit: next }).then(
      answer => { if (wanted.current === next) show(answer.text); }, failure => setError(message(failure)));
  };
  const save = () => {
    setPending(true);
    setError("");
    rpc.call("roles.save", { projectId, role: role.key, text: draft, expected: current!.hash }).then(
      () => { onChanged(); onClose(); },
      failure => { setError(message(failure)); setPending(false); });
  };
  return <Dialog title={`${editable ? "Edit role" : "Role"} · ${role.label}`} onClose={onClose}
    description={<><code>{role.key}</code>{role.file && <> · <code>{role.file}</code></>}</>}>
    {editable && !!others.length && <p className="break-words text-xs text-amber-600 dark:text-amber-400">
      {others.map(other => other.label).join(", ")} {others.length === 1 ? "uses" : "use"} the same file. A change applies to {others.length === 1 ? "both" : "all of them"}.
    </p>}
    {editable && role.source === "config" && <p className="break-words text-xs text-amber-600 dark:text-amber-400">
      This text is in the builder config. Saving moves it to <code>{fileOf(role)}</code>: sessions then get it in their instructions, not in the brief.
    </p>}
    {current ? <>
      {editable && !!versions.length && <div className="space-y-1">
        <p className="text-sm">History</p>
        <Select value={version} onValueChange={choose}>
          <SelectTrigger aria-label="History" className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="current">Current text</SelectItem>
            {versions.map(item => <SelectItem key={item.commit} value={item.commit}>{when(item.date)} — {item.subject}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>}
      <TextField value={draft} onChange={setDraft} room={editable ? current.room : undefined} readOnly={!editable} />
    </> : !error && <p className={muted}>Reading the text…</p>}
    {error && <p role="alert" className={errorText}>{error}</p>}
    <DialogFooter>
      <Button type="button" variant="outline" size="sm" onClick={onClose}>{editable ? "Cancel" : "Close"}</Button>
      {editable && <Button type="button" size="sm" disabled={!current || pending || shown !== version || !draft.trim()} onClick={save}>Save</Button>}
    </DialogFooter>
  </Dialog>;
}

function AddDialog({ projectId, list, onClose, onChanged }: { projectId: string; list: RoleList; onClose: () => void; onChanged: () => void }) {
  const rpc = useRpc<typeof rolesContract>();
  const sources = list.roles.filter(role => role.models.length);
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [from, setFrom] = useState((sources.find(role => role.key === "impl") ?? sources[0])?.key ?? "");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const models = sources.find(role => role.key === from)?.models ?? [];
  const add = () => {
    setPending(true);
    setError("");
    rpc.call("roles.add", { projectId, key, label, text, modelsFrom: from }).then(
      () => { onChanged(); onClose(); },
      failure => { setError(message(failure)); setPending(false); });
  };
  return <Dialog title="Add role" onClose={onClose}>
    <label className="block space-y-1">
      <span className="text-sm">Key</span>
      <Input className="h-8" aria-label="Key" value={key} maxLength={32} onChange={event => setKey(event.target.value)} />
      <span className={`block ${muted}`}>Lowercase letters, digits and hyphens. It cannot be changed later.</span>
    </label>
    <label className="block space-y-1">
      <span className="text-sm">Label</span>
      <Input className="h-8" aria-label="Label" value={label} maxLength={64} onChange={event => setLabel(event.target.value)} />
    </label>
    <div className="space-y-1">
      <p className="text-sm">Models</p>
      <Select value={from} onValueChange={setFrom}>
        <SelectTrigger aria-label="Models" className="h-8 w-full text-xs"><SelectValue placeholder="No role has launch models" /></SelectTrigger>
        <SelectContent>{sources.map(role => <SelectItem key={role.key} value={role.key}>Same as {role.label} ({role.key})</SelectItem>)}</SelectContent>
      </Select>
      {!!models.length && <p className={muted}>{models.join(", then ")}</p>}
    </div>
    <TextField value={text} onChange={setText} room={list.room} />
    {error && <p role="alert" className={errorText}>{error}</p>}
    <DialogFooter>
      <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancel</Button>
      <Button type="button" size="sm" disabled={pending || !key || !label.trim() || !from || !text.trim()} onClick={add}>Add role</Button>
    </DialogFooter>
  </Dialog>;
}

function DeleteDialog({ projectId, role, onClose, onChanged }: { projectId: string; role: ListedRole; onClose: () => void; onChanged: () => void }) {
  const rpc = useRpc<typeof rolesContract>();
  const [blockedBy, setBlockedBy] = useState<{ card: string; threadId: string; title: string }[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const remove = () => {
    setPending(true);
    setError("");
    rpc.call("roles.delete", { projectId, role: role.key }).then(
      answer => {
        if (answer.blockedBy.length) return setBlockedBy(answer.blockedBy);
        onChanged();
        onClose();
      },
      failure => { setError(message(failure)); setPending(false); });
  };
  const blocked = blockedBy.length > 0;
  return <Dialog title={`Delete role · ${role.label}?`} onClose={onClose}>
    {blocked ? <>
      <p role="alert" className={errorText}>Not deleted: {blockedBy.length} {blockedBy.length === 1 ? "session works" : "sessions work"} with this role.</p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {blockedBy.map(item => <li key={`${item.card}-${item.threadId}`} className="break-words"><b>{item.card}</b> · {item.title} · <code>{item.threadId}</code></li>)}
      </ul>
      <p className={muted}>Archive these sessions, or wait for them to finish, then delete the role.</p>
    </> : <p className="break-words text-sm">
      Removes <b>{role.key}</b> from the Work Board catalog, the launch rules and the role files. The text stays in the Git history of the rules repository, but this page cannot restore a deleted role.
    </p>}
    {error && <p role="alert" className={errorText}>{error}</p>}
    <DialogFooter>
      <Button type="button" variant="outline" size="sm" onClick={onClose}>{blocked ? "Close" : "Cancel"}</Button>
      {!blocked && <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={remove}>Delete role</Button>}
    </DialogFooter>
  </Dialog>;
}

export function RolesSection({ projectId, list, error, onChanged }: {
  projectId: string; list?: RoleList; error?: string; onChanged: () => void;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const editable = list?.editable ?? false;
  const close = () => setOpen(null);
  return <SettingsSection title="Roles" bodyClassName="space-y-3 text-sm"
    action={error !== undefined ? <Button type="button" variant="outline" size="sm" onClick={onChanged}>Retry</Button>
      : editable ? <Button type="button" variant="outline" size="sm" onClick={() => setOpen({ kind: "add" })}>Add role</Button> : undefined}>
    {error !== undefined ? <p className={errorText}>Could not read the roles: {error}</p>
      : !list ? <p className={muted}>Reading the roles…</p>
      : <>
        {list.reason && <p className="break-words text-xs text-amber-600 dark:text-amber-400">Read-only: {list.reason}</p>}
        {!list.catalogAvailable && <p className={muted}>Work Board's role catalog cannot be read, so its labels are missing and roles cannot be added or deleted.</p>}
        {!list.roles.length ? <p className={muted}>This project has no roles.</p> : <div className="divide-y divide-border">
          <div className={`${columns} hidden text-xs text-muted-foreground @min-[36rem]/settings:grid`}>
            <p>Role</p><p>File</p><p className="text-right">Characters</p><p>Models</p><p />
          </div>
          {list.roles.map(role => <div key={role.key} role="group" aria-label={role.label} className={columns}>
            <div className="min-w-0"><p className="break-words font-medium">{role.label}</p><p className={muted}>{role.key}</p></div>
            <div className="min-w-0">
              {role.file ? <code className="break-all text-xs">{role.file}</code>
                : <p className={muted}>{role.source === "config" ? "Text in builder config" : "No text"}</p>}
              {role.problem && <p role="alert" className={errorText}>Not added: {role.problem}</p>}
            </div>
            <p className="text-xs @min-[36rem]/settings:text-right">{role.length === null ? "—" : count(role.length)}</p>
            <div className="min-w-0 text-xs">
              {role.models.length ? role.models.map(model => <p key={model} className="break-words">{model}</p>) : <p className={muted}>No launch entry</p>}
            </div>
            <div className="flex gap-1">
              <Button type="button" variant="ghost" size="sm" aria-label={`${editable ? "Edit" : "View"} ${role.label}`}
                onClick={() => setOpen({ kind: "edit", role })}>{editable ? "Edit" : "View"}</Button>
              {editable && <Button type="button" variant="ghost" size="sm" aria-label={`Delete ${role.label}`}
                onClick={() => setOpen({ kind: "delete", role })}>Delete</Button>}
            </div>
          </div>)}
        </div>}
        {open?.kind === "add" && <AddDialog projectId={projectId} list={list} onClose={close} onChanged={onChanged} />}
        {open?.kind === "edit" && <RoleDialog projectId={projectId} role={open.role} editable={editable} onClose={close} onChanged={onChanged}
          others={open.role.file ? list.roles.filter(other => other.key !== open.role.key && other.file === open.role.file) : []} />}
        {open?.kind === "delete" && <DeleteDialog projectId={projectId} role={open.role} onClose={close} onChanged={onChanged} />}
      </>}
  </SettingsSection>;
}
