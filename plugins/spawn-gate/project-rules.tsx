import { useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { RolesDetail, SourceDetail, Supplier } from "./rules-source";
import { ResultPart } from "./brief-preview";
import { textConfigSchemas, type TextConfigKey } from "./config-fields";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { Switch } from "./components/ui/switch";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";

export type SourceValues = {
  sourceEnabled?: boolean; sourceClonePath?: string; sourceBranch?: string; sourceRootFile?: string; sourceSkillsDir?: string; sourceAllowSync?: boolean;
  rolesEnabled?: boolean; roleFiles?: Record<string, string>;
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const time = (at: number) => new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const outcomes = { updated: "updated", up_to_date: "up to date", blocked: "blocked", failed: "failed" };
const muted = "break-words text-xs text-muted-foreground";

function OwnRules({ detail }: { detail: SourceDetail }) {
  const { source, sync, skills } = detail;
  return <>
    <p className={muted}>Every new session of this project gets these, also when Spawn Gate is off.</p>
    <div className="space-y-1">
      <p className="font-medium">Rules source</p>
      <p className="break-words"><code>{detail.clonePath}</code> · branch {detail.branch}</p>
      {sync ? <>
        <p className={muted}>Last update check: {outcomes[sync.lastAttempt.outcome]} · {time(sync.lastAttempt.at)}</p>
        {sync.lastAttempt.reason && <p className={muted}>{sync.lastAttempt.reason}</p>}
        {sync.lastUpdate && <p className={muted}>Last update: {time(sync.lastUpdate.at)} · {sync.lastUpdate.from.slice(0, 7)} → {sync.lastUpdate.to.slice(0, 7)}</p>}
      </> : <p className={muted}>{detail.allowSync ? "No update check recorded yet." : "Update from the server is off."}</p>}
    </div>
    {source.ok ? <>
      <ResultPart title="Root file" part={{ source: detail.rootFile ?? "", text: detail.preview ?? "",
        summary: `${source.rootLength.toLocaleString("en-US")} / ${source.cap.toLocaleString("en-US")} characters` }} />
      <div className="space-y-1">
        <p className="font-medium">Skills</p>
        <p className={muted}>{skills?.selectable.join(", ") || "None"}</p>
      </div>
      {!!skills?.skipped.length && <ResultPart title="Skipped skills" part={{ source: "Skills that sessions do not get, with the reason.",
        summary: String(skills.skipped.length + skills.moreSkipped),
        text: [...skills.skipped.map(skill => `${skill.name} · ${skill.reason}`), ...(skills.moreSkipped ? [`${skills.moreSkipped} more`] : [])].join("\n") }} />}
    </> : <>
      <div className="space-y-1">
        <p className="font-medium">Root file</p>
        <p className={muted}>{detail.rootFile ?? "No root file set"}{source.rootLength !== null && ` · ${source.rootLength.toLocaleString("en-US")} / ${source.cap.toLocaleString("en-US")} characters`}</p>
        <p role="alert" className="break-words text-xs text-destructive">Not added: {source.reason}. Sessions get this reason instead.</p>
      </div>
      <div className="space-y-1">
        <p className="font-medium">Skills</p>
        <p className={muted}>None: the root rules problem must be fixed first.</p>
      </div>
    </>}
  </>;
}

function RoleFilesSummary({ roles, gateEnabled }: { roles?: RolesDetail; gateEnabled?: boolean }) {
  if (!roles?.enabled) return null;
  if (!(gateEnabled ?? roles.gateEnabled)) {
    return <p className={muted}>Role files are not added while Spawn Gate is off.</p>;
  }
  const total = roles.files.length;
  const bad = roles.files.filter(file => !file.ok).length;
  if (bad > 0) {
    return <p role="alert" className="break-words text-xs text-destructive">
      Role files: {bad} of {total} cannot be added. See Role files in Project settings.
    </p>;
  }
  return <p className={muted}>Role files: {total} set. A session gets the file of its role in its instructions.</p>;
}

export function ProjectRules({ answer, error, gateEnabled, onRefresh }: {
  answer?: { supplier: Supplier; detail: SourceDetail | null; roles?: RolesDetail }; error?: string; gateEnabled?: boolean; onRefresh: () => void;
}) {
  return <SettingsSection title="Project rules" bodyClassName="space-y-4 text-sm"
    action={error !== undefined || answer?.supplier === "own"
      ? <Button type="button" variant="outline" size="sm" onClick={onRefresh}>{error === undefined ? "Refresh" : "Retry"}</Button> : undefined}>
    {error !== undefined ? <p className="break-words text-xs text-destructive">Could not read the rules source: {error}</p>
      : !answer ? <p className={muted}>Checking the rules source…</p>
      : <>
        {answer.detail ? <OwnRules detail={answer.detail} />
          : <p className={muted}>{answer.supplier === "project-instructions"
            ? "The rules, skills and launch source of this project come from Project Instructions."
            : "This project has no rules source, so sessions get no root rules or skills. Turn on Own rules source in Project settings."}</p>}
        <RoleFilesSummary roles={answer.roles} gateEnabled={gateEnabled} />
      </>}
  </SettingsSection>;
}

const fields = textConfigSchemas(path => path.startsWith("/"), path => !path.startsWith("/"));

/** Saves on blur or Enter once valid. An unsaved edit stays in the field with its error. */
function SourceText({ label, description, placeholder, field, value, save }: {
  label: string; description?: string; placeholder?: string; field: TextConfigKey; value: string; save: (value: string) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const saved = useRef(value);
  useEffect(() => {
    const previous = saved.current;
    saved.current = value;
    setDraft(current => current === previous ? value : current);
  }, [value]);
  const commit = () => {
    if (draft === value) return setError("");
    const invalid = draft && fields[field].safeParse(draft).error;
    if (invalid) return setError(`${label} ${invalid.issues[0]!.message}`);
    save(draft).then(stored => {
      setError("");
      // The server can store another value, such as a default, that equals the one already shown before the edit.
      if (typeof stored === "string") setDraft(current => current === draft ? stored : current);
    }, failure => setError(message(failure)));
  };
  return <SettingsWithControl label={label} description={description} controlPlacement="below">
    <Input className="h-8" aria-label={label} placeholder={placeholder} value={draft} aria-invalid={error ? true : undefined}
      onChange={event => setDraft(event.target.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(); }} />
    {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
  </SettingsWithControl>;
}

function SourceSwitch({ label, description, checked, save }: { label: string; description: string; checked: boolean; save: (value: boolean) => Promise<unknown> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  return <div>
    <SettingsWithControl label={label} description={description}>
      <Switch aria-label={label} checked={checked} disabled={pending} onCheckedChange={next => {
        setPending(true);
        setError("");
        save(next).catch(failure => setError(message(failure))).finally(() => setPending(false));
      }} />
    </SettingsWithControl>
    {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
  </div>;
}

function RoleFileRow({ label, value, status, isDraft, save, remove }: {
  label: string; value: string; status?: RolesDetail["files"][number]; isDraft: boolean;
  save: (value: string) => Promise<void>; remove: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  const saved = useRef(value);
  useEffect(() => {
    const previous = saved.current;
    saved.current = value;
    setDraft(current => current === previous ? value : current);
  }, [value]);
  const commit = (allowEmptyDraft = false) => {
    if (!draft && isDraft && allowEmptyDraft) return setError("");
    if (!isDraft && draft === value) return setError("");
    const invalid = fields.roleFile.safeParse(draft).error;
    if (invalid) return setError(`${label} file ${invalid.issues[0]!.message}`);
    save(draft).then(() => setError(""), failure => setError(message(failure)));
  };
  return <div className="flex flex-col gap-2.5 @min-[36rem]/settings:flex-row @min-[36rem]/settings:items-start @min-[36rem]/settings:justify-between @min-[36rem]/settings:gap-5">
    <div className="min-w-0 flex-1">
      <p className="text-sm font-normal text-foreground">{label}</p>
      {!isDraft && status && status.file === value ? (
        status.ok
          ? <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{status.length?.toLocaleString("en-US")} characters</p>
          : <p role="alert" className="mt-0.5 break-words text-xs text-destructive">Not added: {status.reason}. Sessions get the path and this reason instead.</p>
      ) : isDraft ? <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">Enter a path inside the folder.</p> : null}
    </div>
    <div className="w-full shrink-0 @min-[36rem]/settings:w-88">
      <div className="flex items-center gap-2">
        <Input className="h-8" aria-label={`${label} file`} value={draft} aria-invalid={error ? true : undefined}
          onChange={event => setDraft(event.target.value)} onBlur={() => commit(true)}
          onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(false); }} />
        <Button asChild variant="ghost" size="icon" className="size-7 shrink-0 text-[18px] leading-none text-muted-foreground">
          <button type="button" aria-label={`Remove ${label} file`} title="Remove" disabled={removing}
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              setRemoving(true);
              setError("");
              remove().catch(failure => setError(message(failure))).finally(() => setRemoving(false));
            }}>×</button>
        </Button>
      </div>
      {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
    </div>
  </div>;
}

/** The settings of the own source. Each one saves alone, apart from the launch form. */
export function RulesSourceSettings({ projectId, values, roles, gateEnabled, onSaved }: {
  projectId: string; values: SourceValues; roles?: RolesDetail; gateEnabled?: boolean; onSaved: (projectId: string, values: SourceValues) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [draftRoles, setDraftRoles] = useState<string[]>([]);
  const save = (key: keyof SourceValues) => async (value: string | boolean) => {
    const result = await rpc.call("config.set", { projectId, key, value } as never) as SourceValues;
    onSaved(projectId, result);
    return result[key];
  };
  const saveRoleFile = (role: string) => async (value: string) => {
    const result = await rpc.call("config.set", { projectId, key: `roleFiles.${role}`, value } as never);
    setDraftRoles(list => list.filter(item => item !== role));
    onSaved(projectId, result as SourceValues);
  };
  const configured = values.roleFiles ?? {};
  const statusByRole = new Map((roles?.files ?? []).map(entry => [entry.role, entry]));
  const labelByRole = new Map<string, string>();
  for (const entry of roles?.catalog ?? []) labelByRole.set(entry.key, entry.label);
  for (const entry of roles?.files ?? []) if (!labelByRole.has(entry.role)) labelByRole.set(entry.role, entry.label);
  const savedKeys = [
    ...(roles?.files ?? []).map(entry => entry.role).filter(role => Object.hasOwn(configured, role)),
    ...Object.keys(configured).filter(role => !statusByRole.has(role)).sort(),
  ];
  const activeDrafts = draftRoles.filter(role => !Object.hasOwn(configured, role));
  const availableRoles = (roles?.catalog ?? []).filter(entry => !Object.hasOwn(configured, entry.key) && !activeDrafts.includes(entry.key));
  const showGateWarning = Boolean(values.rolesEnabled) && !(gateEnabled ?? roles?.gateEnabled ?? true);

  return <div className="space-y-5 border-t border-border pt-4">
    <h3 className="text-sm font-semibold">Rules source</h3>
    <SourceText label="Folder" description="Absolute path of a local Git clone. Own rules source and Role files both read it." field="clonePath" value={values.sourceClonePath ?? ""} save={save("sourceClonePath")} />
    <SourceText label="Branch" field="branch" value={values.sourceBranch ?? ""} save={save("sourceBranch")} />
    <SourceSwitch label="Own rules source" checked={values.sourceEnabled ?? false} save={save("sourceEnabled")}
      description="On: rules, skills and the launch source come from this folder. Off: Spawn Gate asks Project Instructions." />
    <SourceText label="Root file" placeholder="Not set"
      description={values.sourceEnabled ? "Path inside the folder. At most 4,096 characters." : "Path inside the folder. At most 4,096 characters. Needed to turn on Own rules source."}
      field="rootFile" value={values.sourceRootFile ?? ""} save={save("sourceRootFile")} />
    {values.sourceEnabled && <>
      <SourceText label="Skills folder" description="Path inside the folder." field="skillsDir" value={values.sourceSkillsDir ?? ""} save={save("sourceSkillsDir")} />
      <SourceSwitch label="Update from the server" checked={values.sourceAllowSync ?? false} save={save("sourceAllowSync")}
        description="Before a launch, fast-forwards a clean folder that is behind its branch." />
    </>}
    <SourceSwitch label="Role files" checked={values.rolesEnabled ?? false} save={save("rolesEnabled")}
      description="On: a session that Spawn Gate starts for a card gets the file of its role in its instructions. Rules, skills and the launch source do not change." />
    {showGateWarning && <p role="alert" className="break-words text-xs text-destructive">Spawn Gate is off for this project, so role files are not added.</p>}
    <div className="space-y-5">
      {savedKeys.map(role => <RoleFileRow key={role} label={labelByRole.get(role) ?? role} value={configured[role]!}
        status={statusByRole.get(role)} isDraft={false} save={saveRoleFile(role)} remove={() => saveRoleFile(role)("")} />)}
      {activeDrafts.map(role => <RoleFileRow key={role} label={labelByRole.get(role) ?? role} value=""
        isDraft={true} save={saveRoleFile(role)} remove={async () => setDraftRoles(list => list.filter(item => item !== role))} />)}
      <div className="flex flex-col gap-2.5 @min-[36rem]/settings:flex-row @min-[36rem]/settings:items-center @min-[36rem]/settings:justify-between @min-[36rem]/settings:gap-5">
        <p className="text-xs text-muted-foreground">Path inside the folder. A role without a file gets nothing extra.</p>
        <Select value="" disabled={availableRoles.length === 0} onValueChange={role => {
          if (role) setDraftRoles(list => list.includes(role) ? list : [...list, role]);
        }}>
          <SelectTrigger aria-label="Add role file" className="h-8 w-56 max-w-full text-xs">
            <SelectValue placeholder="Add role file" />
          </SelectTrigger>
          <SelectContent>
            {availableRoles.map(entry => <SelectItem key={entry.key} value={entry.key}>{entry.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </div>
  </div>;
}
