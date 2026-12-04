import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { GateActivity } from "./activity";
import { invalidBranch, isBuilderBranch } from "./branch";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Switch } from "./components/ui/switch";
import { Textarea } from "./components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";
import { invalidRemote, isBuilderRemote } from "./remote";

type Values = { enabled: boolean; method: "script" | "instruction" | "card"; instruction: string; instructionFile: string; templateFile: string; script: string; remote: string; branch: string; machine: string; ttlMinutes: number; modelTiers?: Record<string, string>; planPartExperimentRole?: string; catalogManagerThreadId?: string };
type Project = { id: string; name: string; values: Values };

type LaunchValues = Omit<Values, "enabled">;

function ProjectForm({ project, onSave }: { project: Project; onSave: (projectId: string, value: LaunchValues) => void }) {
  // Autosave sends the whole form, so leave out tiers that agents change one at a time.
  const { enabled, modelTiers, planPartExperimentRole, catalogManagerThreadId, ...settings } = project.values;
  const [value, setValue] = useState(settings);
  const form = useRef<HTMLFormElement>(null);
  const lastChange = useRef(value);
  const [invalid, setInvalid] = useState(false);
  const update = (patch: Partial<LaunchValues>) => setValue(current => ({ ...current, ...patch }));
  useEffect(() => {
    if (lastChange.current === value) return;
    lastChange.current = value;
    const valid = (form.current?.checkValidity() ?? false) && isBuilderRemote(value.remote) && isBuilderBranch(value.branch);
    setInvalid(!valid);
    if (valid) onSave(project.id, value);
  }, [value, project.id, onSave]);
  return <form ref={form} onSubmit={event => event.preventDefault()} className="space-y-5">
      <SettingsWithControl label="Launch method">
        <Select value={value.method} onValueChange={method => update({ method: method as Values["method"] })}>
          <SelectTrigger aria-label="Launch method" className="@min-[36rem]/settings:w-36"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="script">Script</SelectItem><SelectItem value="card">Card</SelectItem><SelectItem value="instruction">Instruction</SelectItem></SelectContent>
        </Select>
      </SettingsWithControl>
      {value.method === "card" ? <>
        <SettingsWithControl label="Brief template file" description="Path relative to the Project Instructions clone. Card mode also needs model tiers (bb agent-spawn-gate config set modelTiers.<tier>)." controlPlacement="below">
          <Input aria-label="Brief template file" maxLength={500} value={value.templateFile ?? ""} onChange={e => update({ templateFile: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Execution machine" description="Machine ID or name for child sessions. Leave blank to use normal placement." controlPlacement="below">
          <Input aria-label="Execution machine" value={value.machine} maxLength={200} onChange={e => update({ machine: e.target.value })} />
        </SettingsWithControl>
      </> : value.method === "script" ? <>
        <SettingsWithControl label="Builder repository" description="For projects without enabled Project Instructions. Leave blank to use the project's Git remote." controlPlacement="below">
          <Input aria-label="Builder repository" value={value.remote} maxLength={2000} onChange={e => update({ remote: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Builder branch" description="For projects without enabled Project Instructions. Leave blank to use the remote default branch." controlPlacement="below">
          <Input aria-label="Builder branch" value={value.branch} maxLength={1024} onChange={e => update({ branch: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Execution machine" description="Machine ID or name for child sessions. Leave blank to use normal placement." controlPlacement="below">
          <Input aria-label="Execution machine" value={value.machine} maxLength={200} onChange={e => update({ machine: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Launch script" description="Path to the JSON builder in the selected Git source." controlPlacement="below">
          <Input aria-label="Launch script" value={value.script} required maxLength={500} onChange={e => update({ script: e.target.value })} />
        </SettingsWithControl>
      </> : <>
        <SettingsWithControl label="Launch instruction file" description="Path relative to the process clone when Project Instructions is enabled." controlPlacement="below">
          <Input aria-label="Launch instruction file" maxLength={500} value={value.instructionFile ?? ""} onChange={e => update({ instructionFile: e.target.value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Launch instructions" description="Instruction text for projects without enabled Project Instructions." controlPlacement="below">
          <Textarea aria-label="Launch instructions" rows={6} maxLength={20_000} required={enabled && !value.instructionFile?.trim()} value={value.instruction} onChange={e => update({ instruction: e.target.value, method: "instruction" })} />
        </SettingsWithControl>
      </>}
      <SettingsWithControl label="Admission lifetime, minutes" description="Time to use a newly issued one-use admission before it expires (1–60 minutes).">
        <Input aria-label="Admission lifetime, minutes" className="w-24" type="number" min={1} max={60} required value={Number.isNaN(value.ttlMinutes) ? "" : value.ttlMinutes} onChange={e => update({ ttlMinutes: e.target.valueAsNumber })} />
      </SettingsWithControl>
      <p role="status" className="min-h-4 text-xs text-muted-foreground">{!isBuilderRemote(value.remote) ? invalidRemote
        : !isBuilderBranch(value.branch) ? invalidBranch
        : invalid ? "Enter valid values to save these changes." : "Changes are saved automatically for the selected project."}</p>
  </form>;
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
  const save = useCallback((projectId: string, values: Partial<Values>) => {
    const update = () => setProjects(current => current!.map(p => p.id === projectId ? { ...p, values: { ...p.values, ...values } } : p));
    const toggling = values.enabled !== undefined;
    if (!toggling) update();
    setSaveError("");
    // Keep edits in order and show the gate state only after it is saved.
    writes.current = writes.current.then(() => rpc.call("settings.write", { projectId, values })).then(
      () => { if (toggling) update(); },
      error => { setSaveError(`Could not save settings: ${error instanceof Error ? error.message : String(error)}. Edit the setting to retry.`); },
    );
    return writes.current;
  }, [rpc]);
  useEffect(() => {
    let active = true;
    rpc.call("settings.read", null).then(result => {
      if (!active) return;
      setProjects(result.projects);
      setSelected(result.projects[0]?.id ?? "");
    }, error => { if (active) setError(String(error)); });
    return () => { active = false; };
  }, [rpc]);
  const project = projects?.find(p => p.id === selected);
  const projectSelect = project && projects && (
    <Select value={selected} onValueChange={setSelected} disabled={projects.length === 1}>
      <SelectTrigger aria-label="Project" className="w-36 max-w-full">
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
        if (enabled && project.values.method === "instruction" && !project.values.instruction.trim() && !project.values.instructionFile?.trim()) {
          setSaveError("Add launch instructions before enabling Spawn Gate.");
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
    {!showActivity && <ProfileSettings key={selected} projectId={selected} />}
    {showActivity ? <>
      <GateActivity key={selected} projectId={selected} days={days} onDaysChange={setDays} />
      <details className="group">
        <Button asChild variant="outline" className="w-full cursor-pointer list-none justify-between px-3 font-normal [&::-webkit-details-marker]:hidden">
          <summary>
            Project settings
            <Icon name="ChevronDown" className="size-4 opacity-50 group-open:rotate-180" />
          </summary>
        </Button>
        <div className="@container/settings rounded-md border border-border p-4 mt-2">
          <ProjectForm key={selected} project={project} onSave={save} />
        </div>
      </details>
    </> : <SettingsSection title="Session launches" bodyClassName="space-y-5">
      <SettingsWithControl label="Enable Spawn Gate">{gateSwitch}</SettingsWithControl>
      <ProjectForm key={selected} project={project} onSave={save} />
    </SettingsSection>}
  </div>;
}

function ProfileSettings({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [scope, setScope] = useState<"host" | "project">("host");
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [manager, setManager] = useState("");
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const target = scope === "project" ? projectId : undefined;
  const read = useCallback(async () => {
    const result = await rpc.call("profiles.settings.read", { projectId: target });
    const row = result.profiles.find(row => row.key === key);
    setValue(row ? JSON.stringify(row.value, null, 2) : "");
    setNotice(row ? (row.scope ? "Project override loaded." : "Host entry loaded.") : "No entry with this key.");
    setSaved(false);
  }, [rpc, target, key]);

  useEffect(() => {
    let current = true;
    rpc.call("config.get", { projectId, key: "catalogManagerThreadId" }).then(
      result => { if (current) setManager(result.catalogManagerThreadId ?? ""); },
      () => {},
    );
    return () => { current = false; };
  }, [rpc, projectId]);

  function run(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    void action().catch(error => {
      setSaved(false);
      setNotice(error instanceof Error ? error.message : String(error));
    }).finally(() => setBusy(false));
  }
  async function write(remove: boolean) {
    await rpc.call("profiles.settings.write", { projectId: target, key, value: remove ? null : JSON.parse(value) });
    if (remove) setValue("");
    setSaved(true);
    setNotice(remove ? "Entry removed." : "Entry saved.");
  }
  return <SettingsSection title="Staffing profiles" bodyClassName="space-y-4">
    <p className="text-sm text-muted-foreground">Only the owner should change these settings. BB cannot verify the settings caller. Each catalog change is recorded and sent to the owner.</p>
    <SettingsWithControl label="Project catalog manager">
      <Input aria-label="Project catalog manager thread ID" value={manager} onChange={event => setManager(event.target.value)} />
      <Button disabled={busy} onClick={() => run(async () => {
        await rpc.call("config.set", { projectId, key: "catalogManagerThreadId", value: manager });
        setSaved(true);
        setNotice("Project catalog manager saved.");
      })}>Save manager</Button>
    </SettingsWithControl>
    <SettingsWithControl label="Catalog scope">
      <Select value={scope} onValueChange={next => { setScope(next === "project" ? "project" : "host"); setValue(""); setNotice(""); }}>
        <SelectTrigger aria-label="Catalog scope"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="host">Host catalog</SelectItem><SelectItem value="project">Project override</SelectItem></SelectContent>
      </Select>
    </SettingsWithControl>
    <SettingsWithControl label="Profile key">
      <Input aria-label="Profile key" value={key} onChange={event => { setKey(event.target.value); setValue(""); }} />
      <Button variant="outline" disabled={busy || !key} onClick={() => run(read)}>Load</Button>
    </SettingsWithControl>
    <Textarea aria-label="Profile JSON" rows={8} value={value} onChange={event => setValue(event.target.value)}
      placeholder='{"label":"Standard","heavy":false,"primary":{"providerId":"example","modelId":"model-example","effort":"medium"},"equivalents":[]}' />
    <div className="flex gap-2">
      <Button disabled={busy || !key || !value} onClick={() => run(() => write(false))}>Save profile</Button>
      <Button variant="outline" disabled={busy || !key} onClick={() => run(() => write(true))}>Remove entry</Button>
    </div>
    {notice && <p role={saved ? "status" : "alert"} className="text-sm">{notice}</p>}
  </SettingsSection>;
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
