import { useEffect, useRef, useState } from "react";
import { UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import type { ListedRole, RoleList, rolesContract } from "./roles";
import type { PullRequestState } from "./roles-pr";
import { Button } from "./components/ui/button";
import { Dialog, DialogFooter } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { Icon } from "./components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection } from "./components/ui/settings-section";
import { Textarea } from "./components/ui/textarea";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const muted = "break-words text-xs text-muted-foreground";
const errorText = "break-words text-xs text-destructive";
const warning = "text-amber-600 dark:text-amber-400";
const columns = "flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 @min-[36rem]/settings:grid @min-[36rem]/settings:items-start @min-[36rem]/settings:gap-3";
const withModels = "@min-[36rem]/settings:grid-cols-[minmax(0,1.3fr)_minmax(0,1.4fr)_5rem_minmax(0,1.8fr)_auto]";
const withoutModels = "@min-[36rem]/settings:grid-cols-[minmax(0,1.3fr)_minmax(0,2fr)_5rem_auto]";
/** How often the list is read again while a pull request is being checked. */
const POLL_MS = 5_000;
const tones = {
  checking: "text-blue-600 dark:text-blue-400", merged: "text-emerald-600 dark:text-emerald-400",
  failed: "text-destructive", conflict: "text-destructive", behind: warning, waiting: warning, closed: warning,
};
const labels = { checking: "checking", failed: "check failed", conflict: "not merged", behind: "out of date", waiting: "waiting", merged: "merged", closed: "closed" };
const count = (value: number) => value.toLocaleString("en-US");
const when = (date: string) => new Date(date).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fileOf = (role: ListedRole) => role.file ?? `roles/${role.key}.md`;

type Open = { kind: "edit" | "delete"; role: ListedRole } | { kind: "add" };

function Spinner() {
  return <Icon name="Spinner" aria-hidden className="mr-1 inline-block size-3 shrink-0 animate-spin motion-reduce:animate-none" />;
}

/** What the role's pull request means for the owner. */
function PullBanner({ pr, file, branch }: { pr: PullRequestState; file: string; branch: string }) {
  const [title, text] = {
    checking: ["Checking", `PR #${pr.number} is open. It merges by itself when the checks pass.`],
    failed: [`Check failed: ${pr.check}`, "Your text is kept in the PR. Fix it and save again."],
    conflict: [`Not merged: ${file} changed on ${branch}`, "Your text is kept in the PR. Saving replaces the newer change; choose Current text under History to see it."],
    behind: [`Out of date: ${branch} moved`, "This branch must be up to date before merging. Save again to rebuild the PR."],
    waiting: ["Waiting", pr.autoMerge ? "The checks passed, but an open conversation or a required review holds the merge. Open the PR to finish it."
      : "Auto-merge is not on for this pull request. Open the PR to finish it."],
    merged: ["Merged", "New sessions get this text."],
    closed: ["Closed without merging", "The branch keeps its current text."],
  }[pr.state];
  return <div role="status" className={`rounded-md border border-current px-3 py-2 text-xs ${tones[pr.state]}`}>
    <p className="break-words font-semibold">{pr.state === "checking" && <Spinner />}{title}</p>
    {pr.detail.map((line, i) => <p key={i} className="break-words text-foreground">{line}</p>)}
    <p className="break-words text-foreground">{text}</p>
    <p className="flex flex-wrap gap-x-3">
      <UrlLink href={pr.url} className="underline">Open pull request #{pr.number}</UrlLink>
      {pr.checkUrl && <UrlLink href={pr.checkUrl} className="underline">Open check</UrlLink>}
    </p>
  </div>;
}

function TextField({ value, onChange, room, readOnly, note }: { value: string; onChange?: (value: string) => void; room?: number; readOnly?: boolean; note?: string }) {
  return <label className="block space-y-1">
    <span className="text-sm">Text</span>
    <Textarea aria-label="Text" rows={12} className="font-mono text-xs" value={value} readOnly={readOnly}
      onChange={event => onChange?.(event.target.value)} />
    <span className={`block ${room !== undefined && value.length > room ? errorText : muted}`}>
      {count(value.length)} characters{room !== undefined && ` of ${count(room)}`}{note}
    </span>
  </label>;
}

/** Edits one role's text, or only shows it where roles cannot be changed here. */
function RoleDialog({ projectId, list, role, others, editable, onClose, onChanged }: {
  projectId: string; list: RoleList; role: ListedRole; others: ListedRole[]; editable: boolean; onClose: () => void; onChanged: () => void;
}) {
  const rpc = useRpc<typeof rolesContract>();
  const [current, setCurrent] = useState<{ text: string; hash: string; room: number; pending?: { number: number; text: string } }>();
  const [versions, setVersions] = useState<{ commit: string; date: string; subject: string }[]>([]);
  const [version, setVersion] = useState("current");
  const [draft, setDraft] = useState("");
  // The version whose text the draft holds; it lags the selection until that text is read.
  const [shown, setShown] = useState("current");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const wanted = useRef("current");
  // Once the owner chose or typed a text, a new state of the pull request no longer replaces it.
  const touched = useRef(false);
  useEffect(() => {
    rpc.call("roles.read", { projectId, role: role.key }).then(
      answer => {
        if (touched.current) return;
        const first = answer.pending ? "pending" : "current";
        wanted.current = first;
        setVersion(first);
        setShown(first);
        setCurrent(answer);
        setDraft(answer.pending?.text ?? answer.text);
      }, failure => setError(message(failure)));
    // The history only adds the choice of an earlier text, so its failure hides the choice.
    if (editable) rpc.call("roles.history", { projectId, role: role.key }).then(answer => setVersions(answer.versions.slice(answer.keepNewest ? 0 : 1)), () => {});
  }, [rpc, projectId, role.key, editable, role.pr?.state]);
  const choose = (next: string) => {
    touched.current = true;
    wanted.current = next;
    setVersion(next);
    setError("");
    const show = (text: string) => { setDraft(text); setShown(next); };
    if (next === "current") return show(current!.text);
    if (next === "pending") return show(current!.pending!.text);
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
  const hint = !editable ? null : list.pullRequests ? "Save opens a pull request that merges after the checks."
    : list.branch ? `Save pushes straight to ${list.branch}.` : null;
  return <Dialog title={`${editable ? "Edit role" : "Role"} · ${role.label}`} onClose={onClose}
    description={<><code>{role.key}</code>{role.file && <> · <code>{role.file}</code></>}</>}>
    {editable && !!others.length && <p className={`break-words text-xs ${warning}`}>
      {others.map(other => other.label).join(", ")} {others.length === 1 ? "uses" : "use"} the same file. A change applies to {others.length === 1 ? "both" : "all of them"}.
    </p>}
    {editable && role.source === "config" && <p className={`break-words text-xs ${warning}`}>
      This text is in the builder config. Saving moves it to <code>{fileOf(role)}</code>: sessions then get it in their instructions, not in the brief.
    </p>}
    {role.pr && <PullBanner pr={role.pr} file={fileOf(role)} branch={list.branch ?? "the branch"} />}
    {current ? <>
      {editable && (!!versions.length || current.pending) && <div className="space-y-1">
        <p className="text-sm">History</p>
        <Select value={version} onValueChange={choose}>
          <SelectTrigger aria-label="History" className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            {current.pending && <SelectItem value="pending">Pending edit (PR #{current.pending.number})</SelectItem>}
            <SelectItem value="current">Current text</SelectItem>
            {versions.map(item => <SelectItem key={item.commit} value={item.commit}>{when(item.date)} — {item.subject}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>}
      <TextField value={draft} onChange={value => { touched.current = true; setDraft(value); }} room={editable ? current.room : undefined} readOnly={!editable}
        note={current.pending && ` · current text ${count(current.text.length)}`} />
      {editable && current.pending && <p className={muted}>To drop this edit, choose Current text and save.</p>}
    </> : !error && <p className={muted}>Reading the text…</p>}
    {error && <p role="alert" className={errorText}>{error}</p>}
    <DialogFooter>
      {hint && <p className={`${muted} sm:mr-auto sm:self-center`}>{hint}</p>}
      <Button type="button" variant="outline" size="sm" onClick={onClose}>{editable ? "Cancel" : "Close"}</Button>
      {editable && <Button type="button" size="sm" disabled={!current || pending || shown !== version || (!draft.trim() && !current.pending)} onClick={save}>{pending && <Spinner />}Save</Button>}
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

export function RolesSection({ projectId, list, error, onChanged, onPoll }: {
  projectId: string; list?: RoleList; error?: string; onChanged: () => void; onPoll?: () => void;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const editable = list?.editable ?? false;
  // Card mode and a branch that takes only pull requests edit the text of existing role files, nothing else.
  const filesOnly = Boolean(list?.cardMode || list?.pullRequests);
  const canAdd = editable && !filesOnly;
  const canEdit = (role: ListedRole) => editable && (!filesOnly || !!role.file);
  const grid = `${columns} ${list?.cardMode ? withoutModels : withModels}`;
  const checking = list?.roles.some(role => role.pr?.state === "checking");
  useEffect(() => {
    if (!checking || !onPoll) return;
    const timer = setTimeout(onPoll, POLL_MS);
    return () => clearTimeout(timer);
  }, [checking, list, onPoll]);
  const close = () => setOpen(null);
  // The list is read again while the dialog is open.
  const fresh = (role: ListedRole) => list?.roles.find(other => other.key === role.key) ?? role;
  return <SettingsSection title="Roles" bodyClassName="space-y-3 text-sm"
    action={error !== undefined ? <Button type="button" variant="outline" size="sm" onClick={onChanged}>Retry</Button>
      : canAdd ? <Button type="button" variant="outline" size="sm" onClick={() => setOpen({ kind: "add" })}>Add role</Button> : undefined}>
    {error !== undefined ? <p className={errorText}>Could not read the roles: {error}</p>
      : !list ? <p className={muted}>Reading the roles…</p>
      : <>
        {list.reason && <p className={`break-words text-xs ${warning}`}>Read-only: {list.reason}</p>}
        {editable && filesOnly && <p className={muted}>
          {list.cardMode && "Card launch: this page edits the text of roles that have a file. "}
          {list.pullRequests && <><code>{list.branch}</code> accepts only pull requests: Save opens one.{!list.cardMode && " Roles cannot be added or deleted here."}</>}
        </p>}
        {list.pullRequestError && <p role="alert" className={errorText}>Could not read the pull requests: {list.pullRequestError}</p>}
        {!list.catalogAvailable && <p className={muted}>Work Board's role catalog cannot be read, so its labels are missing and roles cannot be added or deleted.</p>}
        {!list.roles.length ? <p className={muted}>This project has no roles.</p> : <div className="divide-y divide-border">
          <div className={`${grid} hidden text-xs text-muted-foreground @min-[36rem]/settings:grid`}>
            <p>Role</p><p>File</p><p className="text-right">Characters</p>{!list.cardMode && <p>Models</p>}<p />
          </div>
          {list.roles.map(role => <div key={role.key} role="group" aria-label={role.label} className={grid}>
            <div className="min-w-0"><p className="break-words font-medium">{role.label}</p><p className={muted}>{role.key}</p></div>
            <div className="min-w-0">
              {role.file ? <code className="break-all text-xs">{role.file}</code>
                : <p className={muted}>{role.source === "config" ? "Text in builder config" : "No text"}</p>}
              {role.pr && <p className={`break-words text-xs ${tones[role.pr.state]}`}>PR #{role.pr.number} · {role.pr.state === "checking" && <Spinner />}{labels[role.pr.state]}</p>}
              {role.problem && <p role="alert" className={errorText}>Not added: {role.problem}</p>}
            </div>
            <p className="text-xs @min-[36rem]/settings:text-right">{role.length === null ? "—" : count(role.length)}</p>
            {!list.cardMode && <div className="min-w-0 text-xs">
              {role.models.length ? role.models.map(model => <p key={model} className="break-words">{model}</p>) : <p className={muted}>No launch entry</p>}
            </div>}
            <div className="flex gap-1">
              <Button type="button" variant="ghost" size="sm" aria-label={`${canEdit(role) ? "Edit" : "View"} ${role.label}`}
                onClick={() => setOpen({ kind: "edit", role })}>{canEdit(role) ? "Edit" : "View"}</Button>
              {canAdd && <Button type="button" variant="ghost" size="sm" aria-label={`Delete ${role.label}`}
                onClick={() => setOpen({ kind: "delete", role })}>Delete</Button>}
            </div>
          </div>)}
        </div>}
        {open?.kind === "add" && <AddDialog projectId={projectId} list={list} onClose={close} onChanged={onChanged} />}
        {open?.kind === "edit" && <RoleDialog projectId={projectId} list={list} role={fresh(open.role)} editable={canEdit(open.role)} onClose={close} onChanged={onChanged}
          others={open.role.file ? list.roles.filter(other => other.key !== open.role.key && other.file === open.role.file) : []} />}
        {open?.kind === "delete" && <DeleteDialog projectId={projectId} role={open.role} onClose={close} onChanged={onChanged} />}
      </>}
  </SettingsSection>;
}
