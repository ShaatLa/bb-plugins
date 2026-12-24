import { useEffect, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc, useSdk, type StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import { SLOTS_CHANGED, type SettingKey, type SettingsFormView, type RpcMethods } from "./contract";
import { Button } from "./components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsBadge, SettingsRowList, SettingsSection } from "./components/ui/settings-section";
import { Switch } from "./components/ui/switch";
import { LoadingSkeleton } from "./components/ui/skeleton";
import { ThreadPickerDialog } from "./thread-picker-dialog";
import { debounce, useStatus } from "./use-status";
import { Choice, Collapsible, Nested, NumberRow, ResetButton, Row, TextRow, errorClass, minutes } from "./settings-fields";

type Contract = { [K in "settingsRead" | "settingsWrite" | "observer"]: { input: StandardSchemaV1<RpcMethods[K]["input"]>; output: StandardSchemaV1<RpcMethods[K]["output"]> } };
export const EVENTS = [
  ["warn", "Expiry warning", "An idle lease is approaching expiry."],
  ["expire", "Lease expired", "A lease expired and its slot was freed."],
  ["revoke", "Lease revoked", "A manager revoked a lease."],
  ["gate-hold", "Disk space", "When a machine's free disk fell below the minimum, and when it recovered."],
  ["grant", "Slot granted", "A thread received a slot."],
  ["release", "Slot released", "A thread freed its slot."],
  ["transfer", "Slot transferred", "A lease changed holders."],
  ["capacity", "Capacity changed", "A pool capacity was changed."],
  ["unleased-load", "Unleased load", "A checkout used many cores without a heavy slot."],
  ["idle-lease", "Idle heavy lease", "A heavy slot was held while its checkout stayed idle for the configured minutes."],
] as const;
const events = EVENTS;
const MACHINE_MAX = 9999;
/** Field ids of the machine-specific group; their errors are dropped when another machine is shown. */
const machineFieldId = (id: string) => ["heavyCapacity", "heavyCapacityWithModel", "localModelCapacity", "serviceCapacity", "loadMax", "gateSamples", "gateIntervalSeconds", "remoteHosts"].includes(id)
  || ["remoteHosts:", "remoteHostsWithModel:", "deviceHosts:", "machineTools:", "remoteLoadMax:"].some(prefix => id.startsWith(prefix));
// Settings that hold `key=value` entries are read into Maps: a typed device name such as `constructor` or `__proto__` is data, never a property of an object.
const readMap = (text: unknown, separator: string) => new Map<string, string>(String(text ?? "").split(separator).map(entry => entry.trim()).filter(Boolean).map(entry => { const [key, value] = entry.split("="); return [key, value ?? ""] as [string, string]; }));
const writeMap = (map: Map<string, string>, separator: string) => [...map].map(([key, value]) => `${key}=${value}`).join(separator);

type Errors = Record<string, string>;

export function SlotsSettings() {
  const rpc = useRpc<Contract>(), sdk = useSdk(), navigate = useBbNavigate();
  const { view } = useStatus({ clock: false });
  const [data, setData] = useState<SettingsFormView | null>(null);
  // `error` is for failures that belong to no field (the page did not load, the connection dropped); a refused write shows at its own field in `fieldErrors`.
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [effective, setEffective] = useState<RpcMethods["observer"]["output"] | null>(null);
  const projectId = String(data?.values.observerProjectId ?? "");
  useEffect(() => { let cancelled = false; void Promise.resolve().then(() => sdk.projects.list({ includePersonal: true })).then(async list => {
    // The saved project shows by name at once; the tracker checks of all projects take longer.
    const saved = list.find(project => project.id === projectId);
    if (!cancelled && saved) setProjects(current => current.some(project => project.id === saved.id) ? current : [...current, saved]);
    const choices = await Promise.all(list.map(async project => {
      try { const result = await rpc.call("observer", { projectId: project.id }); return (result.ok && result.data.tracker) || project.id === projectId ? project : null; }
      catch { return project.id === projectId ? project : null; }
    }));
    if (!cancelled) setProjects(choices.filter((project): project is NonNullable<typeof project> => project !== null));
  }).catch(() => {}); return () => { cancelled = true; }; }, [sdk, rpc, projectId]);
  // An answer belongs to the project it was asked for: another selection starts unconfirmed. A refresh for the same project keeps the shown answer.
  useEffect(() => { setEffective(null); }, [projectId]);
  useEffect(() => { let cancelled = false; if (projectId) void rpc.call("observer", {}).then(result => { if (!cancelled) setEffective(result); }).catch(() => { if (!cancelled) setEffective(null); }); return () => { cancelled = true; }; }, [rpc, projectId, data]);
  // What the lookups found for one observer id; it shows only while that id is still the saved observer.
  const [observerInfo, setObserverInfo] = useState<{ id: string; title: string; project: string | null } | null>(null);
  // Which machine the page shows: "this" or a host id. Page-local, never stored. The fields of the shown machine are keyed by it, so a draft, an error or a
  // pending autosave belongs to its own machine and cannot move to another one.
  const [machine, setMachine] = useState("this");
  // Bumped after "Use heavy capacity" or "Use default" is saved, so the field starts again without its draft and error.
  const [restarted, setRestarted] = useState<ReadonlyMap<string, number>>(new Map());
  const eventRef = useRef<() => void>(() => {});
  useRealtime(SLOTS_CHANGED, () => eventRef.current());
  useEffect(() => {
    let disposed = false;
    let pending = false;
    let again = false;
    let stale = false;
    async function read(initial = false) {
      // An event received while hidden is remembered and refetched when visible.
      if (!initial && document.visibilityState === "hidden") { stale = true; return; }
      if (pending) { again = true; return; }
      pending = true;
      stale = false;
      try {
        const result = await rpc.call("settingsRead", {});
        if (disposed) return;
        if (result.ok) setData(result.data); else if (initial) setError(result.error.message);
      } catch (cause) { if (!disposed && initial) setError(String(cause)); }
      pending = false;
      if (!disposed && again) { again = false; void read(); }
    }
    const events = debounce(() => { void read(); });
    eventRef.current = events.call;
    const onVisibility = () => { if (stale && document.visibilityState !== "hidden") { events.cancel(); void read(); } };
    document.addEventListener("visibilitychange", onVisibility);
    void read(true);
    return () => {
      disposed = true;
      events.cancel();
      eventRef.current = () => {};
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rpc]);
  const observer = String(data?.values.observerThreadId ?? "");
  useEffect(() => {
    let disposed = false;
    if (!observer) return;
    void (async () => {
      try {
        const thread = await sdk.threads.get({ threadId: observer });
        if (disposed) return;
        const title = thread.title || thread.titleFallback || "Observer thread";
        setObserverInfo({ id: observer, title, project: null });
        const project = await sdk.projects.get({ projectId: thread.projectId });
        if (!disposed) setObserverInfo({ id: observer, title, project: project.name });
      } catch { /* the title and project are decoration; the id stays selectable */ }
    })();
    return () => { disposed = true; };
  }, [sdk, observer]);

  const forget = (fieldId: string) => () => setFieldErrors(current => { if (!(fieldId in current)) return current; const { [fieldId]: _gone, ...rest } = current; return rest; });
  /** Writes one setting and returns once the new form is shown. A refusal is kept at `fieldId` (null: the caller shows it) and rethrown, so a field keeps its draft. */
  async function save(key: SettingKey, value: number | string | null, fieldId: string | null = key) {
    setBusy(true); setError(null);
    if (fieldId) forget(fieldId)();
    let refusal: Error | null = null;
    try {
      const result = await rpc.call("settingsWrite", value === null ? { unset: [key] } : { values: { [key]: value } });
      if (!result.ok) {
        refusal = new Error(result.error.message);
        if (fieldId) setFieldErrors(current => ({ ...current, [fieldId]: result.error.message }));
        throw refusal;
      }
      setData(result.data);
    } catch (cause) {
      if (cause !== refusal && fieldId) setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    } finally { setBusy(false); }
  }
  const apply = (key: SettingKey, value: number | string | null, fieldId: string | null = key) => { void save(key, value, fieldId).catch(() => {}); };
  const showMachine = (id: string) => { setMachine(id); setFieldErrors(current => Object.fromEntries(Object.entries(current).filter(([fieldId]) => !machineFieldId(fieldId)))); };
  if (!data) return <>{error ? <p role="alert" className="text-sm text-destructive">{error}</p> : <LoadingSkeleton label="Loading Slots settings…" />}</>;
  const { values, defaults, cores } = data;
  const shown = observerInfo && observerInfo.id === observer ? observerInfo : null;
  const observerTitle = shown?.title ?? "Observer thread", observerProject = shown?.project ?? null;
  const latest = view?.gates[view.localHostId]?.latest;
  const disk = view?.disk?.[view.localHostId];
  const field = (fieldId: string) => ({ error: fieldErrors[fieldId] ?? null, onEdit: forget(fieldId) });
  const number = (key: SettingKey, label: string, min: number, max: number, hint?: string, step = 1) =>
    <NumberRow key={key} settingKey={key} label={label} description={[key === "heavyCapacityWithModel" ? "Default: heavy jobs capacity" : `Default ${defaults[key]}`, hint].filter(Boolean).join(" · ")}
      value={values[key]} fallback={key === "heavyCapacityWithModel" ? values.heavyCapacity : defaults[key]} min={min} max={max} step={step}
      onCommit={value => save(key, value)} onReset={() => save(key, null)} {...field(key)} />;
  const choice = (key: SettingKey, label: string, description: string, options: [string, string][], ariaLabel = label) =>
    <Row key={key} label={label} description={description} error={fieldErrors[key]} errorId={`${key}-error`}>
      <Choice settingKey={key} label={ariaLabel} value={String(values[key])} fallback={String(defaults[key])} options={options} onChange={value => apply(key, value)} error={fieldErrors[key]} errorId={`${key}-error`} />
    </Row>;
  const selected = String(values.observerEvents).split(",").filter(Boolean);
  const machines = String(values.remoteHosts ?? "").split(",").map(entry => entry.trim()).filter(Boolean).map(entry => entry.split("=") as [string, string]);
  const withModels = readMap(values.remoteHostsWithModel, ","), deviceHosts = readMap(values.deviceHosts, ","), toolsByHost = readMap(values.machineTools, ";"), loadLimits = readMap(values.remoteLoadMax, ",");
  const known = (data.hosts ?? []).filter(host => host.id !== view?.localHostId);
  const nameOf = (id: string) => known.find(host => host.id === id)?.name ?? id;
  const addable = known.filter(host => !machines.some(([id]) => id === host.id));
  const saveMap = (key: "remoteHostsWithModel" | "deviceHosts" | "remoteLoadMax", map: Map<string, string>, fieldId: string | null) => save(key, writeMap(map, ","), fieldId);
  const writeTools = (id: string, tools: string) => save("machineTools", writeMap(new Map(toolsByHost).set(id, tools), ";"), `machineTools:${id}`);
  const writeMachines = (next: [string, string | number][], fieldId = "remoteHosts") => save("remoteHosts", next.length ? next.map(([id, capacity]) => `${id}=${capacity}`).join(",") : null, fieldId);
  // The machine on show: This Mac, or a listed machine. A machine that left the list (removed here or elsewhere) falls back to This Mac.
  const shownId = machine !== "this" && machines.some(([id]) => id === machine) ? machine : "this";
  const remote = shownId !== "this";
  const id = shownId, name = nameOf(id), capacity = machines.find(([other]) => other === id)?.[1] ?? "";
  const restart = (key: string) => setRestarted(current => new Map(current).set(key, (current.get(key) ?? 0) + 1));
  const selector = <div className="flex min-w-0 flex-wrap items-center gap-2">
    <Select value={shownId} onValueChange={showMachine}>
      <SelectTrigger aria-label="Machine" className="w-72 max-w-full"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="this">This Mac</SelectItem>
        {machines.map(([other]) => <SelectItem key={other} value={other}>{nameOf(other)}{known.find(host => host.id === other)?.connected === false ? " · offline" : ""}</SelectItem>)}
      </SelectContent>
    </Select>
    {remote && known.find(host => host.id === id)?.connected === false && <SettingsBadge>offline</SettingsBadge>}
  </div>;
  const thisMac = <SettingsRowList>
    {number("heavyCapacity", "Heavy jobs capacity", 0, cores, `max ${cores} (CPU cores). Zero disables the pool.`)}
    {number("heavyCapacityWithModel", "Heavy jobs with a local model", 0, cores, "Reset follows heavy jobs capacity")}
    {number("localModelCapacity", "Local model capacity", 0, data.maxima.localModelCapacity ?? 16, `Local model runs on this Mac. max ${data.maxima.localModelCapacity ?? 16}. Zero disables the pool.`)}
    {number("serviceCapacity", "Servers", 0, data.maxima.serviceCapacity ?? 64, `Long-lived servers with a port (--pool service) on this Mac, outside heavy jobs. max ${data.maxima.serviceCapacity ?? 64}. Zero turns the pool off and drops its queue.`)}
    {number("loadMax", "Load limit", 0.1, cores, `Work starts only while this Mac's load stays under it. max ${cores} (CPU cores)${latest ? ` · now ${latest.load1.toFixed(1)}` : ""}`, 0.1)}
    <Nested title="Advanced">{number("gateSamples", "Checks in a row", 1, 100)}{number("gateIntervalSeconds", "Seconds between checks", 1, 3600)}</Nested>
  </SettingsRowList>;
  const inherited = !withModels.has(id), limitSet = loadLimits.has(id);
  const device = [...deviceHosts].find(([, owner]) => owner === id)?.[0] ?? "";
  const otherMachine = <SettingsRowList>
    <NumberRow settingKey="remoteHosts" label="Heavy jobs capacity" description="Most heavy jobs that run on this machine at once." value={capacity} min={0} max={MACHINE_MAX}
      onCommit={value => save("remoteHosts", machines.map(([other, n]) => `${other}=${other === id ? value : n}`).join(","), `remoteHosts:${id}`)} {...field(`remoteHosts:${id}`)} />
    <NumberRow key={`with-model:${restarted.get(`with-model:${id}`) ?? 0}`} settingKey="remoteHostsWithModel" label="Heavy jobs with a local model" value={withModels.get(id) ?? capacity} min={0} max={MACHINE_MAX}
      description={inherited ? `Capacity while a local model runs on this machine. Inherits ${capacity} from heavy jobs capacity.` : "Capacity while a local model runs on this machine."}
      onCommit={value => saveMap("remoteHostsWithModel", new Map(withModels).set(id, String(value)), `remoteHostsWithModel:${id}`)}
      action={inherited ? undefined : <Button type="button" size="sm" variant="ghost" aria-label="Use heavy capacity" onMouseDown={event => event.preventDefault()}
        onClick={() => { const next = new Map(withModels); next.delete(id); void saveMap("remoteHostsWithModel", next, `remoteHostsWithModel:${id}`).then(() => restart(`with-model:${id}`)).catch(() => {}); }}>Use heavy capacity</Button>}
      {...field(`remoteHostsWithModel:${id}`)} />
    <TextRow settingKey="deviceHosts" label="Model device" description="Name of the device that runs local models on this machine." value={device}
      check={text => { if (/[,=]/.test(text)) return "Use no commas or equals signs."; const owner = deviceHosts.get(text); return text && owner !== undefined && owner !== id ? `Already used for ${nameOf(owner)}.` : null; }}
      onCommit={text => { const next = new Map([...deviceHosts].filter(([, owner]) => owner !== id)); if (text) next.set(text, id); return saveMap("deviceHosts", next, `deviceHosts:${id}`); }} {...field(`deviceHosts:${id}`)} />
    <TextRow settingKey="machineTools" label="Installed tools" description="Comma-separated list, for example go,docker." value={toolsByHost.get(id) ?? ""}
      check={text => /[;=]/.test(text) ? "Use no semicolons or equals signs." : null}
      onCommit={text => writeTools(id, text)} {...field(`machineTools:${id}`)} />
    <NumberRow key={`load:${restarted.get(`load:${id}`) ?? 0}`} settingKey="remoteLoadMax" label="Load limit" value={loadLimits.get(id) ?? ""} min={1} max={MACHINE_MAX} placeholder="auto"
      description={limitSet ? "Work starts there only while this machine's load stays under it." : "Not set: this machine's core count is used, or this Mac's load limit when it has no reading."}
      onCommit={value => saveMap("remoteLoadMax", new Map(loadLimits).set(id, String(value)), `remoteLoadMax:${id}`)}
      action={limitSet ? <Button type="button" size="sm" variant="ghost" aria-label="Use default load limit" onMouseDown={event => event.preventDefault()}
        onClick={() => { const next = new Map(loadLimits); next.delete(id); void saveMap("remoteLoadMax", next, `remoteLoadMax:${id}`).then(() => restart(`load:${id}`)).catch(() => {}); }}>Use default</Button> : undefined}
      {...field(`remoteLoadMax:${id}`)} />
  </SettingsRowList>;
  const confirmed = projectId && effective?.ok && effective.data.projectId === projectId ? effective.data : null;
  const unconfirmed = Boolean(projectId) && !confirmed;
  const managerActive = confirmed?.source === "manager";
  const trackerHint = !projectId ? "Use the current manager of the selected project's tracker." : !confirmed ? "Observer status unconfirmed" : confirmed.tracker ? `${confirmed.tracker.name} · ${managerActive ? `Current manager: ${confirmed.title ?? confirmed.threadId}` : "Manager unavailable. Using the fallback thread."}` : "Manager unavailable. Using the fallback thread.";
  const observerSummary = `${unconfirmed ? "Observer status unconfirmed" : managerActive ? `${confirmed?.title ?? confirmed?.threadId} · ${confirmed?.tracker?.name ?? "Work Board"}` : observer ? `${observerTitle}${projectId ? " · Fallback" : observerProject ? ` · ${observerProject}` : ""}` : "No observer"} · ${selected.length} of ${events.length} events on`;
  const trackerChoices = projectId && !projects.some(project => project.id === projectId) ? [{ id: projectId, name: projectId }, ...projects] : projects;
  return <div className="max-w-2xl space-y-6">
    <p className="text-xs text-muted-foreground">Changes apply immediately.</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {view?.settingsWarnings?.map(message => <p key={message} role="alert" className="text-sm text-amber-700 dark:text-amber-400">{message}</p>)}
    {/* The machine selector stays usable while a write runs; the fields below it lock until the answer arrives, so two edits of one host map never lose a value. */}
    <SettingsSection title="Machine" description="Pick This Mac or another machine; only the settings of that machine show. Threads on a listed machine lease it; slots-run --spill runs heavy work there when this Mac is full." banner={selector}>
      <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {addable.length > 0 && <Select value="" onValueChange={add => { void writeMachines([...machines, [add, 2]]).then(() => showMachine(add)).catch(() => {}); }}>
            <SelectTrigger aria-label="Add machine" aria-invalid={fieldErrors.remoteHosts ? true : undefined} aria-describedby={fieldErrors.remoteHosts ? "remoteHosts-error" : undefined} className="w-44 max-w-full"><SelectValue placeholder="Add machine…" /></SelectTrigger>
            <SelectContent>{addable.map(host => <SelectItem key={host.id} value={host.id}>{host.name ?? host.id}</SelectItem>)}</SelectContent>
          </Select>}
          {remote && <Button type="button" size="sm" variant="outline" aria-describedby={fieldErrors.remoteHosts ? "remoteHosts-error" : undefined}
            onClick={() => { void writeMachines(machines.filter(([other]) => other !== id)).then(() => showMachine("this")).catch(() => {}); }}>Remove machine</Button>}
          {String(values.remoteHosts ?? "") !== String(defaults.remoteHosts ?? "") && <ResetButton label="Other machines" onReset={() => { void save("remoteHosts", null).then(() => showMachine("this")).catch(() => {}); }} />}
          {machines.length === 0 && <span className="text-sm text-muted-foreground">No other machines</span>}
        </div>
        {fieldErrors.remoteHosts && <p id="remoteHosts-error" role="alert" className={`mb-3 break-words ${errorClass}`}>{fieldErrors.remoteHosts}</p>}
        <div key={shownId} data-machine={shownId} className="@container min-w-0">{remote ? otherMachine : thisMac}</div>
      </fieldset>
    </SettingsSection>
    <fieldset disabled={busy} aria-busy={busy} className="min-w-0 space-y-6">
      <SettingsSection title="Shared limits" description="Apply to every machine, whichever one is shown above."><SettingsRowList>
        {number("modelHoldMinutes", "Model hold (minutes)", 1, 10080, "Applies to every machine. After this time heavy capacity returns to its high value")}
        {number("memFreeMinPct", "Memory free minimum (%)", 0, 100, `Applies to every machine. ${latest ? `This Mac now ${Math.round(latest.memFreePct)}% free` : "Waiting for a machine reading"}`, 0.1)}
        {number("diskFreeMinGb", "Disk free minimum (GB)", 0, 10000, `Applies to every machine, measured where \`~/.bb-slots/work\` is; below it new heavy work skips the machine and old work mirrors are removed early. 0 turns it off. ${disk?.freeBytes != null ? `This Mac now ${(disk.freeBytes / 1e9).toFixed(1)} GB free${disk.hold ? " (holding new heavy work)" : ""}` : "Waiting for a machine reading"}`)}
      </SettingsRowList></SettingsSection>
      {/* Open by default: per-event recipients are planned for this section. */}
      <Collapsible title="Observer and notifications" summary={observerSummary} open>
        <Row label="Work Board tracker" description={trackerHint} error={fieldErrors.observerProjectId} errorId="observerProjectId-error">
          <Select value={projectId || "none"} onValueChange={value => apply("observerProjectId", value === "none" ? "" : value)}>
            <SelectTrigger className="w-auto max-w-full" data-setting="observerProjectId" aria-label="Choose tracker by bb project"><SelectValue placeholder="Choose project…" /></SelectTrigger>
            <SelectContent><SelectItem value="none">Choose project…</SelectItem>{trackerChoices.map(project => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent>
          </Select>{projectId && <Button size="sm" variant="ghost" onClick={() => apply("observerProjectId", "")}>Clear</Button>}
        </Row>
        <Row label={projectId ? "Fallback thread" : "Observer thread"} description={projectId ? (unconfirmed || managerActive || !observer ? "Receives notifications when Work Board cannot resolve a manager." : <span className="font-medium text-foreground">Currently receiving notifications.</span>) : "Receives manager notifications. Any project's session on this BB server or on a listed machine."} error={fieldErrors.observerThreadId} errorId="observerThreadId-error">
          {observer ? <Button variant="link" className="h-auto min-w-0 max-w-full whitespace-normal p-0 text-left [overflow-wrap:anywhere]" onClick={() => navigate.toThread(observer)}>{observerTitle}{observerProject ? ` · ${observerProject}` : ""}</Button> : <span className="text-sm text-muted-foreground">None</span>}
          <Button size="sm" variant="outline" data-setting="observerThreadId" aria-invalid={fieldErrors.observerThreadId ? true : undefined} aria-describedby={fieldErrors.observerThreadId ? "observerThreadId-error" : undefined} onClick={() => setPicking(true)}>Choose thread…</Button>{observer && <Button size="sm" variant="ghost" onClick={() => apply("observerThreadId", "")}>Clear</Button>}
        </Row>
        <Nested title={`Events · ${selected.length} of ${events.length} on`}>{events.map(([event, label, explanation]) =>
          <Row key={event} label={label} description={explanation} error={fieldErrors[`observerEvents:${event}`]} errorId={`observerEvents-${event}-error`}>
            <Switch data-setting="observerEvents" aria-label={label} aria-invalid={fieldErrors[`observerEvents:${event}`] ? true : undefined} aria-describedby={fieldErrors[`observerEvents:${event}`] ? `observerEvents-${event}-error` : undefined} checked={selected.includes(event)}
              onCheckedChange={checked => apply("observerEvents", (checked ? [...selected, event] : selected.filter(item => item !== event)).join(","), `observerEvents:${event}`)} />
          </Row>)}</Nested>
      </Collapsible>
      <SettingsSection title="Leases" description="How long a slot is held, how often a holder must check in, and who grants.">
        <SettingsRowList>
          {number("leaseTtlMinutes", "Lease time (minutes)", 2, 10080, "a lease lasts the longer of this or its estimate + 15 minutes")}
          {number("heartbeatIntervalMinutes", "Heartbeat interval (minutes)", 1, 10079, "idle holders are warned this long before expiry")}
          {number("maxEstimateMinutes", "Longest estimate (minutes)", 10, 10080, "longer estimates are refused")}
          {choice("grantMode", "Grant mode", "Automatic grants follow queue order and passing machine checks. Manual grants wait for the manager.", [["auto", "Automatic"], ["manual", "Manual (manager grants)"]])}
        </SettingsRowList>
      </SettingsSection>
      <Collapsible title="Advanced" summary={`Load watch ${values.watchPolicy === "off" ? "off" : "warn"} · Docker resync ${values.dockerClockResync} · ports ${values.portFrom}–${values.portTo}`}>
        <Nested title={`Load watch · ${values.watchPolicy === "off" ? "Off" : `Warn · ${values.watchCores} cores for ${values.watchWindowSeconds} s · idle notice ${minutes(Number(values.idleLeaseMinutes))}`}`}>
          {choice("watchPolicy", "Policy", "Warns when processes in a session's checkout use many cores for a while without a heavy slot. Reads only process ids, start times, CPU time and working directories.", [["off", "Off"], ["warn", "Warn"]], "Load watch policy")}
          {number("watchCores", "Cores threshold", 1, cores, `max ${cores} (CPU cores)`)}
          {number("watchWindowSeconds", "Window (seconds)", 60, 900)}
          {number("idleLeaseMinutes", "Idle lease notice (minutes)", 10, 240)}
        </Nested>
        <Nested title="Docker and remote jobs">
          {number("dockerClockSkewLimitMs", "Docker clock skew limit (ms)", 1, Number.MAX_SAFE_INTEGER, "Largest VM clock skew from the host, in either direction, for jobs that opt in to the Docker clock check. Skew within the limit is not zero.")}
          {choice("dockerClockResync", "Docker clock resync", "When the check finds the remote Colima clock out of range, step that VM's clock once and check again before running there. Off keeps the run on this Mac.", [["on", "On"], ["off", "Off"]])}
          {choice("inputTransport", "Carry inputs", "Lets slots-run --git --input send read-only files from a session's slots-inputs folder to the machine that runs the command, and removes them after the run. Off keeps the earlier placement; copies already sent are still removed. Extra source folders: bb slots config set inputRoots.", [["off", "Off"], ["on", "On"]])}
        </Nested>
        <Nested title={`Dev-server ports · ${values.portFrom}–${values.portTo}`}>{number("portFrom", "From port", 1, 65535)}{number("portTo", "To port", 1, 65535)}</Nested>
      </Collapsible>
    </fieldset>
    {picking && <ThreadPickerDialog onClose={() => setPicking(false)} onSelect={id => save("observerThreadId", id, null).then(() => undefined)} />}
  </div>;
}
