import { useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { RolesDetail, SourceDetail, Supplier } from "./rules-source";
import { ResultPart } from "./brief-preview";
import { textConfigSchemas, type TextConfigKey } from "./config-fields";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Switch } from "./components/ui/switch";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";

export type SourceValues = {
  sourceEnabled?: boolean; sourceClonePath?: string; sourceBranch?: string; sourceRootFile?: string; sourceSkillsDir?: string; sourceAllowSync?: boolean;
  rolesEnabled?: boolean; roleFiles?: Record<string, string>; roleWrites?: boolean; rolePushAccount?: string;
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
      Role files: {bad} of {total} cannot be added. See Roles below.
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
          : <p className={muted}>This project has no rules source, so sessions get no root rules or skills. Turn on Own rules source in Project settings.</p>}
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

/** The settings of the own source. Each one saves alone, apart from the launch form. */
export function RulesSourceSettings({ projectId, values, gateEnabled, roleEditing, onSaved }: {
  projectId: string; values: SourceValues; gateEnabled?: boolean;
  /** The launch method lets the Roles list edit: Card, or Script with the bundled builder. */
  roleEditing?: boolean; onSaved: (projectId: string, values: SourceValues) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const save = (key: keyof SourceValues) => async (value: string | boolean) => {
    const result = await rpc.call("config.set", { projectId, key, value } as never) as SourceValues;
    onSaved(projectId, result);
    return result[key];
  };
  const showGateWarning = Boolean(values.rolesEnabled) && gateEnabled === false;
  // Offered only where turning it on would let the Roles list be edited, or to turn it off again.
  const showRoleWrites = Boolean(values.roleWrites) || Boolean(values.rolesEnabled && roleEditing);

  return <div className="space-y-5 border-t border-border pt-4">
    <h3 className="text-sm font-semibold">Rules source</h3>
    <SourceText label="Folder" description="Absolute path of a local Git clone. Own rules source and Role files both read it." field="clonePath" value={values.sourceClonePath ?? ""} save={save("sourceClonePath")} />
    <SourceText label="Branch" field="branch" value={values.sourceBranch ?? ""} save={save("sourceBranch")} />
    <SourceSwitch label="Own rules source" checked={values.sourceEnabled ?? false} save={save("sourceEnabled")}
      description="On: rules, skills and the launch source come from this folder. Off: sessions get no root rules or skills." />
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
    {showRoleWrites && <>
      <SourceSwitch label="Role writes" checked={values.roleWrites ?? false} save={save("roleWrites")}
        description="On: the Roles list can edit the text of roles that have a file (Script mode can also add and delete roles). Each save is pushed to the rules branch; if the branch accepts only pull requests, it opens one that merges by itself after the checks." />
      {values.roleWrites && <SourceText label="Push account" description="gh account used to fetch, push and open pull requests. Empty: Git’s own credentials and the default gh login."
        field="account" value={values.rolePushAccount ?? ""} save={save("rolePushAccount")} />}
    </>}
  </div>;
}
