import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { definePluginApp, UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { GateActivity } from "./activity";
import { BriefPreview } from "./brief-preview";
import { ProjectRules, RulesSourceSettings, type SourceValues } from "./project-rules";
import type { RoleList, rolesContract } from "./roles";
import { RolesSection } from "./roles-section";
import type { RolesDetail, SourceDetail, Supplier } from "./rules-source";
import { invalidBranch, isBuilderBranch } from "./branch";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Switch } from "./components/ui/switch";
import { Textarea } from "./components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";
import { invalidRemote, isBuilderRemote } from "./remote";

type Values = { enabled: boolean; method: "script" | "instruction" | "card"; instruction: string; instructionFile: string; templateFile: string; script: string; remote: string; branch: string; machine: string; ttlMinutes: number; modelTiers?: Record<string, string | string[]>; catalogManagerThreadId?: string } & SourceValues;
type Project = { id: string; name: string; values: Values };

type LaunchValues = Omit<Values, "enabled" | keyof SourceValues>;
type Rules = { projectId: string; answer?: { supplier: Supplier; detail: SourceDetail | null; roles?: RolesDetail }; error?: string };

// With a rules source the launch reads files from it, and without one it reads the typed settings. Unknown is neither.
const isSourced = (supplier?: Supplier) => supplier === "own";

function ProjectForm({ project, supplier, onSave, children }: {
  project: Project; supplier?: Supplier; onSave: (projectId: string, value: LaunchValues) => void; children?: ReactNode;
}) {
  // Autosave sends the whole form, so leave out tiers and the rules source, which change one field at a time.
  const { enabled, modelTiers, catalogManagerThreadId,
    sourceEnabled, sourceClonePath, sourceBranch, sourceRootFile, sourceSkillsDir, sourceAllowSync,
    rolesEnabled, roleFiles, roleWrites, rolePushAccount, ...settings } = project.values;
  const sourced = isSourced(supplier), unsourced = supplier === "none";
  const [value, setValue] = useState(settings);
  const form = useRef<HTMLFormElement>(null);
  const lastChange = useRef(value);
  const [invalid, setInvalid] = useState(false);
  const update = (patch: Partial<LaunchValues>) => setValue(current => ({ ...current, ...patch }));
  useEffect(() => {
    if (lastChange.current === value) return;
    lastChange.current = value;
    lastChange.current = value;
    const valid = (form.current?.checkValidity() ?? false) && isBuilderRemote(value.remote) && isBuilderBranch(value.branch);
    setInvalid(!valid);
    if (valid) onSave(project.id, value);
  }, [value, project.id, onSave]);
  return <div className="space-y-5">
    <form ref={form} onSubmit={event => event.preventDefault()} className="space-y-5">
      <SettingsWithControl label="Launch method">
        <Select value={value.method} onValueChange={method => update({ method: method as Values["method"] })}>
          <SelectTrigger aria-label="Launch method" className="h-8 text-xs @min-[36rem]/settings:w-56"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="script">Script</SelectItem><SelectItem value="card">Card</SelectItem><SelectItem value="instruction">Instruction</SelectItem></SelectContent>
        </Select>
      </SettingsWithControl>
      {value.method === "card" ? <>
        <SettingsWithControl label="Brief template file" description="Path inside the rules source folder. Card mode also needs model tiers (bb agent-spawn-gate config set modelTiers.<tier>)." controlPlacement="below">
          <Input className="h-8" aria-label="Brief template file" maxLength={500} value={value.templateFile ?? ""} onChange={e => update({ templateFile: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Execution machine" description="Machine ID or name for child sessions. Leave blank to use normal placement." controlPlacement="below">
          <Input className="h-8" aria-label="Execution machine" value={value.machine} maxLength={200} onChange={e => update({ machine: e.target.value })} />
        </SettingsWithControl>
      </> : value.method === "script" ? <>
        {!sourced && <><SettingsWithControl label="Builder repository" description="Leave blank to use the project's Git remote." controlPlacement="below">
          <Input className="h-8" aria-label="Builder repository" value={value.remote} maxLength={2000} onChange={e => update({ remote: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Builder branch" description="Leave blank to use the remote default branch." controlPlacement="below">
          <Input className="h-8" aria-label="Builder branch" value={value.branch} maxLength={1024} onChange={e => update({ branch: e.target.value })} />
        </SettingsWithControl></>}
        <SettingsWithControl label="Execution machine" description="Machine ID or name for child sessions. Leave blank to use normal placement." controlPlacement="below">
          <Input className="h-8" aria-label="Execution machine" value={value.machine} maxLength={200} onChange={e => update({ machine: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Launch script" description="Path to the JSON builder in the selected Git source." controlPlacement="below">
          <Input className="h-8" aria-label="Launch script" value={value.script} required maxLength={500} onChange={e => update({ script: e.target.value })} />
        </SettingsWithControl>
      </> : <>
        {!unsourced && <SettingsWithControl label="Launch instruction file" description="Path inside the rules source folder." controlPlacement="below">
          <Input className="h-8" aria-label="Launch instruction file" maxLength={500} required={enabled && sourced} value={value.instructionFile ?? ""} onChange={e => update({ instructionFile: e.target.value })} />
        </SettingsWithControl>}
        {!sourced && <SettingsWithControl label="Launch instructions" description="Text that a session reads before it launches another one." controlPlacement="below">
          <Textarea aria-label="Launch instructions" rows={6} maxLength={20_000} required={enabled && (unsourced || !value.instructionFile?.trim())} value={value.instruction} onChange={e => update({ instruction: e.target.value, method: "instruction" })} />
        </SettingsWithControl>}
      </>}
      <SettingsWithControl label="Admission lifetime, minutes" description="Time to use a newly issued one-use admission before it expires (1–60 minutes).">
        <Input aria-label="Admission lifetime, minutes" className="h-8 w-24" type="number" min={1} max={60} required value={Number.isNaN(value.ttlMinutes) ? "" : value.ttlMinutes} onChange={e => update({ ttlMinutes: e.target.valueAsNumber })} />
      </SettingsWithControl>
    </form>
    {children}
    <p role="status" className="min-h-4 text-xs text-muted-foreground">{!isBuilderRemote(value.remote) ? invalidRemote
      : !isBuilderBranch(value.branch) ? invalidBranch
      : invalid ? "Enter valid values to save these changes." : "Changes are saved automatically for the selected project."}</p>
  </div>;
}

function GateProjectView({ showActivity = false }: { showActivity?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [selected, setSelected] = useState("");
  const [days, setDays] = useState("7");
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [savingGate, setSavingGate] = useState(false);
  const writes = useRef(Promise.resolve());
  const [rules, setRules] = useState<Rules | null>(null);
  const [revision, setRevision] = useState(0);
  const refreshRules = useCallback(() => setRevision(value => value + 1), []);
  const rolesRpc = useRpc<typeof rolesContract>();
  const [roles, setRoles] = useState<{ projectId: string; list?: RoleList; error?: string } | null>(null);
  const [rolesRevision, setRolesRevision] = useState(0);
  const refreshRoles = useCallback(() => setRolesRevision(value => value + 1), []);
  const sourceSaved = useCallback((projectId: string, values: SourceValues) => {
    setProjects(current => current!.map(p => p.id === projectId ? { ...p, values: { ...p.values, ...values } } : p));
    refreshRules();
  }, [refreshRules]);
  const save = useCallback((projectId: string, values: Partial<Values>) => {
    const update = () => setProjects(current => current!.map(p => p.id === projectId ? { ...p, values: { ...p.values, ...values } } : p));
    const toggling = values.enabled !== undefined;
    if (!toggling) update();
    setSaveError("");
    // Keep edits in order and show the gate state only after it is saved.
    writes.current = writes.current.then(() => rpc.call("settings.write", { projectId, values })).then(
      () => { if (toggling) { update(); refreshRules(); } refreshRoles(); },
      error => { setSaveError(`Could not save settings: ${error instanceof Error ? error.message : String(error)}. Edit the setting to retry.`); },
    );
    return writes.current;
  }, [rpc, refreshRules, refreshRoles]);
  useEffect(() => {
    let active = true;
    rpc.call("settings.read", null).then(result => {
      if (!active) return;
      setProjects(result.projects);
      setSelected(result.projects[0]?.id ?? "");
    }, error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, [rpc]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    rpc.call("source.detail", { projectId: selected }).then(
      answer => { if (active) setRules({ projectId: selected, answer }); },
      failure => { if (active) setRules({ projectId: selected, error: failure instanceof Error ? failure.message : String(failure) }); },
    );
    return () => { active = false; };
  }, [rpc, selected, revision]);
  // The roles also depend on the launch method and script, which the launch form saves.
  useEffect(() => {
    if (!showActivity || !selected) return;
    let active = true;
    rolesRpc.call("roles.list", { projectId: selected }).then(
      list => { if (active) setRoles({ projectId: selected, list }); },
      failure => { if (active) setRoles({ projectId: selected, error: failure instanceof Error ? failure.message : String(failure) }); },
    );
    return () => { active = false; };
  }, [rolesRpc, selected, revision, rolesRevision, showActivity]);
  const currentRoles = roles?.projectId === selected ? roles : undefined;
  const project = projects?.find(p => p.id === selected);
  const current = rules?.projectId === selected ? rules : undefined;
  const supplier = current?.answer?.supplier;
  const projectSelect = project && projects && (
    <Select value={selected} onValueChange={setSelected} disabled={projects.length === 1}>
      <SelectTrigger aria-label="Project" className="h-8 w-56 max-w-full text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>{projects.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
    </Select>
  );
  const gateSwitch = project && (
    <Switch
      aria-label="Enable spawn gate for this project"
      checked={project.values.enabled}
      disabled={savingGate}
      onCheckedChange={async enabled => {
        const file = !!project.values.instructionFile?.trim(), text = !!project.values.instruction.trim();
        const ready = isSourced(supplier) ? file : supplier === "none" ? text : file || text;
        if (enabled && project.values.method === "instruction" && !ready) {
          setSaveError(isSourced(supplier) ? "Set the launch instruction file before enabling Spawn Gate." : "Add launch instructions before enabling Spawn Gate.");
          return;
        }
        setSavingGate(true);
        await save(project.id, { enabled });
        setSavingGate(false);
      }}
    />
  );
  const header = showActivity && <header className="flex items-center justify-between gap-3">
    <h1 className="text-xl font-semibold">Spawn Gate</h1>
    <Button asChild variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground">
      <UrlLink href="/settings/plugins/spawn-gate" aria-label="Plugin settings" title="Plugin settings">
        <Icon name="Settings" />
      </UrlLink>
    </Button>
  </header>;

  if (!project) return <div className="space-y-5">
    {header}
    {error ? <p role="alert">{error}</p> : <p>{projects ? "Create a project in bb first." : "Loading projects…"}</p>}
  </div>;
  return <div className="space-y-5">
    {header}
    <SettingsSection title="Project" bodyClassName="space-y-5">
      <SettingsWithControl label="Project">{projectSelect}</SettingsWithControl>
      {showActivity && <SettingsWithControl label="Enable Spawn Gate">{gateSwitch}</SettingsWithControl>}
    </SettingsSection>
    <p role="alert" className="text-xs text-destructive empty:hidden">{saveError}</p>
    {showActivity ? <>
      <ProjectRules answer={current?.answer} error={current?.error} gateEnabled={project.values.enabled} onRefresh={refreshRules} />
      <RolesSection key={`roles-${selected}`} projectId={selected} list={currentRoles?.list} error={currentRoles?.error} onChanged={refreshRules} onPoll={refreshRoles} />
      <GateActivity key={selected} projectId={selected} days={days} onDaysChange={setDays} />
      {/* The form depends on how the project launches, so a changed method or script starts it afresh. */}
      <BriefPreview key={JSON.stringify([selected, project.values.method, project.values.script])} projectId={selected} method={project.values.method}
        tiers={Object.entries(project.values.modelTiers ?? {}).filter(([, value]) => typeof value === "string").map(([name]) => name)} />
      <details className="group">
        <Button asChild variant="outline" className="w-full cursor-pointer list-none justify-between px-3 font-normal [&::-webkit-details-marker]:hidden">
          <summary>
            Project settings
            <Icon name="ChevronDown" className="size-4 opacity-50 group-open:rotate-180" />
          </summary>
        </Button>
        <div className="@container/settings rounded-md border border-border p-4 mt-2">
          <ProjectForm key={selected} project={project} supplier={supplier} onSave={save}>
            <RulesSourceSettings key={selected} projectId={selected} values={project.values} roleEditing={currentRoles?.list?.bundledBuilder || currentRoles?.list?.cardMode} gateEnabled={project.values.enabled} onSaved={sourceSaved} />
          </ProjectForm>
        </div>
      </details>
    </> : <SettingsSection title="Session launches" bodyClassName="space-y-5">
      <SettingsWithControl label="Enable Spawn Gate">{gateSwitch}</SettingsWithControl>
      <ProjectForm key={selected} project={project} supplier={supplier} onSave={save} />
    </SettingsSection>}
  </div>;
}

export function GateSettings() {
  return <GateProjectView />;
}

function GatePage() {
  return <div className="h-full overflow-y-auto">
    <main className="mx-auto w-full max-w-4xl p-4 md:p-6">
      <GateProjectView showActivity />
    </main>
  </div>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: "project-settings", component: GateSettings });
  app.slots.navPanel({ id: "spawn-gate", title: "Spawn Gate", icon: "spawn-gate/entry", path: "activity", component: GatePage });
});
