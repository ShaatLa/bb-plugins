import { useCallback, useEffect, useState } from "react";
import { useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "./server";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { ManagerThreadChooser, managerThreadTitle } from "./manager-thread-chooser";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";
import { Switch } from "./components/ui/switch";

type Row = z.output<typeof rpcContract["profiles.settings.read"]["output"]>["profiles"][number];
type Profile = Row["value"];
type Tuple = Profile["primary"];
type SDK = ReturnType<typeof useSdk>;
type Models = Awaited<ReturnType<SDK["providers"]["models"]>>["models"];
type Option = { value: string; label: string };
const ADD = ":add";
const emptyTuple: Tuple = { providerId: "", modelId: "", effort: "" };
const emptyProfile: Profile = { label: "", heavy: false, primary: emptyTuple, equivalents: [] };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function Picker({ label, value, options, onChange, disabled, placeholder = "Select…" }: {
  label: string; value: string; options: Option[]; onChange: (value: string) => void; disabled?: boolean; placeholder?: string;
}) {
  const missing = value && !options.some(option => option.value === value);
  return <Select value={value} onValueChange={onChange} disabled={disabled}>
    <SelectTrigger aria-label={label} className="h-8 min-w-0 w-full max-w-full text-xs @min-[36rem]/settings:w-56">
      <SelectValue placeholder={placeholder} />
    </SelectTrigger>
    <SelectContent>
      {missing && <SelectItem value={value} disabled>{value} (unavailable)</SelectItem>}
      {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
    </SelectContent>
  </Select>;
}

function ManagerSetting({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [value, setValue] = useState("");
  const [named, setNamed] = useState<{ id: string; title: string }>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void rpc.call("config.get", { projectId, key: "catalogManagerThreadId" }).then(
      result => {
        if (!current) return;
        setValue(result.catalogManagerThreadId ?? "");
        setBusy(false);
      },
      error => { if (current) setError(errorText(error)); },
    );
    return () => { current = false; };
  }, [projectId, rpc]);

  const namedId = named?.id;
  useEffect(() => {
    if (!value || namedId === value) return;
    const abort = new AbortController();
    void sdk.threads.list({ projectId, threadIds: [value], limit: 1, signal: abort.signal }).then(threads => {
      const thread = threads.find(thread => thread.id === value && thread.projectId === projectId);
      if (thread && !abort.signal.aborted) setNamed({ id: value, title: managerThreadTitle(thread) });
    }, () => {});
    return () => abort.abort();
  }, [namedId, projectId, sdk, value]);

  async function change(next: string, title: string) {
    setOpen(false);
    if (busy || next === value) return;
    setBusy(true);
    setError("");
    setNotice("Saving…");
    try {
      await rpc.call("config.set", { projectId, key: "catalogManagerThreadId", value: next });
      setValue(next);
      setNamed(next ? { id: next, title } : undefined);
      setNotice("Manager saved.");
    } catch (error) {
      setError(errorText(error));
      setNotice("");
    } finally {
      setBusy(false);
    }
  }

  const title = value ? (named?.id === value ? named.title : value) : "No manager";
  return <>
    <SettingsWithControl label="Project catalog manager">
      <Button type="button" size="sm" variant="outline" aria-label="Project catalog manager" aria-haspopup="dialog"
        disabled={busy} onClick={() => setOpen(true)}
        className="h-8 min-w-0 max-w-56 justify-between gap-2 overflow-hidden border-input px-2.5 font-normal">
        <span title={title} className="min-w-0 truncate">{title}</span>
        <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
      </Button>
    </SettingsWithControl>
    {open && <ManagerThreadChooser projectId={projectId} current={value}
      onClose={() => setOpen(false)} onPick={(id, name) => void change(id, name)} />}
    {error ? <p role="alert" className="text-xs text-destructive">{error}</p>
      : notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
  </>;
}

function TupleFields({ title, tuple, providers, models, onChange }: {
  title: string; tuple: Tuple; providers: Option[]; models: Models; onChange: (tuple: Tuple) => void;
}) {
  const model = models.find(model => model.id === tuple.modelId);
  return <fieldset className="min-w-0 space-y-3">
    <legend className="text-xs font-medium text-muted-foreground">{title}</legend>
    <SettingsWithControl label="Provider">
      <Picker label={`${title} provider`} value={tuple.providerId} options={providers}
        onChange={providerId => onChange({ ...emptyTuple, providerId })} />
    </SettingsWithControl>
    <SettingsWithControl label="Model">
      <Picker label={`${title} model`} value={tuple.modelId} disabled={!models.length}
        options={models.map(model => ({ value: model.id, label: model.displayName || model.id }))}
        onChange={modelId => onChange({ ...tuple, modelId, effort: "" })} />
    </SettingsWithControl>
    <SettingsWithControl label="Effort">
      <Picker label={`${title} effort`} value={tuple.effort} disabled={!model}
        options={model?.supportedReasoningEfforts.map(effort => ({ value: effort.reasoningEffort, label: effort.label || effort.reasoningEffort })) ?? []}
        onChange={effort => onChange({ ...tuple, effort })} />
    </SettingsWithControl>
    <SettingsWithControl label="Model family prefix" description="Optional. Used for notices about newer models in this family.">
      <Input aria-label={`${title} model family prefix`} className="h-8 @min-[36rem]/settings:w-56" maxLength={200}
        value={tuple.familyPrefix ?? ""} onChange={event => onChange({ ...tuple, familyPrefix: event.target.value || undefined })} />
    </SettingsWithControl>
  </fieldset>;
}

export function ProfileSettings({ projectId, onBusyChange }: { projectId: string; onBusyChange: (busy: boolean) => void }) {
  const [scope, setScope] = useState("host");
  return <SettingsSection title="Staffing profiles" bodyClassName="space-y-4">
    <p className="text-xs text-muted-foreground">Only the owner should change these settings. BB cannot verify the settings caller. Each catalog change is recorded and sent to the owner.</p>
    <ManagerSetting projectId={projectId} />
    <CatalogEditor key={scope} target={scope === "project" ? projectId : undefined}
      scope={scope} onScope={setScope} onBusyChange={onBusyChange} />
  </SettingsSection>;
}

function CatalogEditor({ target, scope, onScope, onBusyChange }: {
  target?: string; scope: string; onScope: (scope: string) => void; onBusyChange: (busy: boolean) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [rows, setRows] = useState<Row[]>();
  const [selection, setSelection] = useState("");
  const [newKey, setNewKey] = useState("");
  const [value, setValue] = useState(emptyProfile);
  const [providers, setProviders] = useState<Option[]>([]);
  const [models, setModels] = useState<Record<string, Models>>({});
  const [discovery, setDiscovery] = useState({ ids: "", error: "" });
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [failedDraft, setFailedDraft] = useState("");
  const key = selection === ADD ? newKey.trim() : selection;
  const row = rows?.find(row => row.key === selection);
  const tuples = [value.primary, ...value.equivalents];
  const ids = [...new Set(tuples.map(tuple => tuple.providerId).filter(Boolean))].sort().join(",");
  const read = useCallback(() => rpc.call("profiles.settings.read", target ? { projectId: target } : {}), [rpc, target]);

  useEffect(() => {
    let current = true;
    void read().then(result => { if (current) setRows(result.profiles); }, error => { if (current) setError(errorText(error)); });
    return () => { current = false; };
  }, [read]);
  useEffect(() => {
    const abort = new AbortController();
    void Promise.resolve().then(() => sdk.providers.list({ signal: abort.signal })).then(result => {
      if (!abort.signal.aborted) setProviders(result.filter(provider => provider.available)
        .map(provider => ({ value: provider.id, label: provider.displayName })));
    }, error => { if (!abort.signal.aborted) setError(errorText(error)); });
    return () => abort.abort();
  }, [sdk]);
  useEffect(() => {
    if (!ids) return;
    const abort = new AbortController();
    void Promise.all(ids.split(",").map(async providerId => {
      try {
        const result = await sdk.providers.models({ providerId, ...(target ? { projectId: target } : {}), preferCached: false, signal: abort.signal });
        if (result.modelLoadError) throw new Error();
        return { providerId, models: result.models.filter(model => model.reasoningDiscovery === "known" && model.supportedReasoningEfforts.length) };
      } catch {
        return { providerId, models: [], error: `Could not load models for ${providerId}.` };
      }
    })).then(results => {
      if (abort.signal.aborted) return;
      setModels(Object.fromEntries(results.map(result => [result.providerId, result.models])));
      setDiscovery({ ids, error: results.flatMap(result => result.error ?? []).join(" ") });
    });
    return () => abort.abort();
  }, [ids, sdk, target]);

  const normalized = { ...value, label: value.label.trim() };
  const draft = JSON.stringify(normalized);
  const valid = /^[a-z][a-z0-9-]{0,31}$/.test(key) && !!normalized.label && normalized.label.length <= 80
    && (selection !== ADD || !rows?.some(row => row.key === key))
    && new Set(tuples.map(tuple => tuple.providerId)).size === tuples.length
    && !!ids && ids === discovery.ids && !discovery.error
    && tuples.every(tuple => (!tuple.familyPrefix || /^\S+[-_.]$/.test(tuple.familyPrefix))
      && models[tuple.providerId]?.some(model => model.id === tuple.modelId
        && model.supportedReasoningEfforts.some(effort => effort.reasoningEffort === tuple.effort)));
  const pending = valid && draft !== JSON.stringify(row?.value) && failedDraft !== JSON.stringify([key, draft]);

  useEffect(() => {
    if (!pending || busy) return;
    const timer = setTimeout(async () => {
      setBusy(true);
      setError("");
      setNotice("Saving…");
      try {
        const payload: Profile = JSON.parse(draft);
        const result = await rpc.call("profiles.settings.write", { ...(target ? { projectId: target } : {}), key, value: payload });
        if (result.status !== "saved") throw new Error(result.reasonCode);
        setRows(rows => [...(rows ?? []).filter(row => row.key !== key), { key, scope: target ?? "", value: payload }]
          .sort((a, b) => a.key.localeCompare(b.key)));
        setSelection(key);
        setNotice("Profile saved.");
      } catch (error) {
        setFailedDraft(JSON.stringify([key, draft]));
        setError(errorText(error));
        setNotice("");
      } finally {
        setBusy(false);
      }
    }, 750);
    return () => clearTimeout(timer);
  }, [pending, busy, draft, key, rpc, target]);
  useEffect(() => {
    onBusyChange(busy || pending);
    return () => onBusyChange(false);
  }, [busy, onBusyChange, pending]);

  function select(next: string) {
    setSelection(next);
    setValue(rows?.find(row => row.key === next)?.value ?? emptyProfile);
    setNewKey("");
    setFailedDraft("");
    setNotice("");
    setError("");
  }
  async function remove() {
    setBusy(true);
    setError("");
    setNotice("Removing…");
    try {
      const result = await rpc.call("profiles.settings.write", { ...(target ? { projectId: target } : {}), key, value: null });
      if (result.status !== "saved") throw new Error(result.reasonCode);
      setSelection("");
      setValue(emptyProfile);
      setRows(undefined);
      setRows((await read()).profiles);
      setNotice("Entry removed.");
    } catch (error) {
      setError(errorText(error));
      setNotice("");
    } finally {
      setBusy(false);
    }
  }
  const locked = busy || pending;
  const discoveryError = ids === discovery.ids ? discovery.error : "";
  return <>
    <SettingsWithControl label="Catalog scope">
      <Picker label="Catalog scope" value={scope} disabled={locked} onChange={onScope}
        options={[{ value: "host", label: "Host catalog" }, { value: "project", label: "Project override" }]} />
    </SettingsWithControl>
    <SettingsWithControl label="Profile key" description={row && !row.scope && target ? "Inherited from the host. Editing creates a project override." : undefined}>
      <Picker label="Profile key" value={selection} disabled={!rows || locked} onChange={select}
        options={[...(rows ?? []).map(row => ({ value: row.key, label: row.key })),
          ...(rows && rows.length < 32 ? [{ value: ADD, label: "Add profile…" }] : [])]} />
    </SettingsWithControl>
    {!!selection && <fieldset className="min-w-0 space-y-3" disabled={busy}>
      {selection === ADD && <SettingsWithControl label="New profile key" description="Start with a lowercase letter. Use lowercase letters, digits or hyphens.">
        <Input aria-label="New profile key" className="h-8 @min-[36rem]/settings:w-56" maxLength={32} value={newKey} onChange={event => setNewKey(event.target.value)} />
      </SettingsWithControl>}
      <SettingsWithControl label="Label">
        <Input aria-label="Profile label" className="h-8 @min-[36rem]/settings:w-56" maxLength={80}
          value={value.label} onChange={event => setValue({ ...value, label: event.target.value })} />
      </SettingsWithControl>
      <SettingsWithControl label="Heavy">
        <Switch aria-label="Heavy profile" checked={value.heavy} onCheckedChange={heavy => setValue({ ...value, heavy })} />
      </SettingsWithControl>
      <TupleFields title="Primary" tuple={value.primary} providers={providers} models={models[value.primary.providerId] ?? []}
        onChange={primary => setValue({ ...value, primary })} />
      {value.equivalents.map((tuple, index) => <div key={index} className="space-y-2 border-t border-border pt-3">
        <TupleFields title={`Equivalent ${index + 1}`} tuple={tuple} providers={providers} models={models[tuple.providerId] ?? []}
          onChange={next => setValue({ ...value, equivalents: value.equivalents.map((item, i) => i === index ? next : item) })} />
        <Button size="sm" variant="ghost" onClick={() => setValue({ ...value, equivalents: value.equivalents.filter((_, i) => i !== index) })}>
          Remove equivalent {index + 1}
        </Button>
      </div>)}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={value.equivalents.length >= 8}
          onClick={() => setValue({ ...value, equivalents: [...value.equivalents, emptyTuple] })}>Add equivalent</Button>
        {row?.scope === (target ?? "") && <Button size="sm" variant="outline" disabled={locked} onClick={() => void remove()}>Remove entry</Button>}
      </div>
    </fieldset>}
    {error || discoveryError ? <p role="alert" className="text-xs text-destructive">{error || discoveryError}</p>
      : (pending || notice || (selection && !valid)) && <p role="status" className="text-xs text-muted-foreground">
        {busy ? notice : pending ? "Saving changes…" : selection && !valid
          ? ids && ids !== discovery.ids ? "Loading models…" : "Complete the profile with a unique key and one valid tuple per provider."
          : notice}
      </p>}
  </>;
}
