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
import { Choice, Collapsible, Nested, NumberField, NumberRow, ResetButton, Row, TextField, errorClass, minutes } from "./settings-fields";

type Contract = { [K in "settingsRead" | "settingsWrite"]: { input: StandardSchemaV1<RpcMethods[K]["input"]>; output: StandardSchemaV1<RpcMethods[K]["output"]> } };
export const EVENTS = [
  ["warn", "Expiry warning", "An idle lease is approaching expiry."],
  ["expire", "Lease expired", "A lease expired and its slot was freed."],
  ["revoke", "Lease revoked", "A manager revoked a lease."],
  ["queue-wait", "Request waiting too long", "Queued work has exceeded the wait threshold."],
  ["gate-hold", "Machine busy too long", "The machine check has failed for too long."],
  ["grant", "Slot granted", "A thread received a slot."],
  ["release", "Slot released", "A thread freed its slot."],
  ["transfer", "Slot transferred", "A lease changed holders."],
  ["capacity", "Capacity changed", "A pool capacity was changed."],
  ["unleased-load", "Unleased load", "A checkout used many cores without a heavy slot."],
  ["idle-lease", "Idle heavy lease", "A heavy slot was held while its checkout stayed idle for the configured minutes."],
] as const;
const events = EVENTS;
const MACHINE_MAX = 9999;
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
  // What the lookups found for one observer id; it shows only while that id is still the saved observer.
  const [observerInfo, setObserverInfo] = useState<{ id: string; title: string; project: string | null } | null>(null);
  // Bumped after "Use heavy capacity" is saved, so that machine's with-model field starts again without its draft and error.
  const [inheritEpoch, setInheritEpoch] = useState<ReadonlyMap<string, number>>(new Map());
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
  if (!data) return <>{error ? <p role="alert" className="text-sm text-destructive">{error}</p> : <LoadingSkeleton label="Loading Slots settings…" />}</>;
  const { values, defaults, cores } = data;
  const shown = observerInfo && observerInfo.id === observer ? observerInfo : null;
  const observerTitle = shown?.title ?? "Observer thread", observerProject = shown?.project ?? null;
  const latest = view?.gates[view.localHostId]?.latest;
  const field = (fieldId: string) => ({ error: fieldErrors[fieldId] ?? null, onEdit: forget(fieldId) });
  const number = (key: SettingKey, label: string, min: number, max: number, hint?: string, step = 1) =>
    <NumberRow key={key} settingKey={key} label={label} description={[key === "heavyCapacityWithModel" ? "Default: heavy jobs capacity" : `Default ${defaults[key]}`, hint].filter(Boolean).join(" · ")}
      value={values[key]} fallback={key === "heavyCapacityWithModel" ? values.heavyCapacity : defaults[key]} min={min} max={max} step={step}
      onCommit={value => save(key, value)} onReset={() => apply(key, null)} {...field(key)} />;
  const choice = (key: SettingKey, label: string, description: string, options: [string, string][], ariaLabel = label) =>
    <Row key={key} label={label} description={description} error={fieldErrors[key]} errorId={`${key}-error`}>
      <Choice settingKey={key} label={ariaLabel} value={String(values[key])} fallback={String(defaults[key])} options={options} onChange={value => apply(key, value)} />
    </Row>;
  const selected = String(values.observerEvents).split(",").filter(Boolean);
  const machines = String(values.remoteHosts ?? "").split(",").map(entry => entry.trim()).filter(Boolean).map(entry => entry.split("=") as [string, string]);
  const withModels = readMap(values.remoteHostsWithModel, ","), deviceHosts = readMap(values.deviceHosts, ","), toolsByHost = readMap(values.machineTools, ";");
  const known = (data.hosts ?? []).filter(host => host.id !== view?.localHostId);
  const nameOf = (id: string) => known.find(host => host.id === id)?.name ?? id;
  const addable = known.filter(host => !machines.some(([id]) => id === host.id));
  const saveMap = (key: "remoteHostsWithModel" | "deviceHosts", map: Map<string, string>, fieldId: string | null) => save(key, writeMap(map, ","), fieldId);
  const writeTools = (id: string, tools: string) => save("machineTools", writeMap(new Map(toolsByHost).set(id, tools), ";"), `machineTools:${id}`);
  const writeMachines = (next: [string, string | number][], fieldId = "remoteHosts") => apply("remoteHosts", next.length ? next.map(([id, capacity]) => `${id}=${capacity}`).join(",") : null, fieldId);
  const machineList = <>
    {fieldErrors.remoteHosts && <p role="alert" className={`mb-3 break-words ${errorClass}`}>{fieldErrors.remoteHosts}</p>}
    {machines.length === 0 && <p className="text-sm text-muted-foreground">No other machines</p>}
    <div className="space-y-3">{machines.map(([id, capacity], index) => {
      const host = known.find(item => item.id === id), name = nameOf(id);
      const device = [...deviceHosts].find(([, machine]) => machine === id)?.[0] ?? "";
      const inherited = !withModels.has(id);
      return <div key={id} data-machine={id} className="@container min-w-0 rounded-lg border border-border p-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2"><span className="min-w-0 break-words font-medium">{name}</span>{host?.connected === false && <SettingsBadge>offline</SettingsBadge>}</div>
          <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${name}`} onClick={() => writeMachines(machines.filter((_, other) => other !== index))}>Remove</Button>
        </div>
        <div className="mt-3 grid min-w-0 grid-cols-1 gap-x-5 gap-y-4 @md:grid-cols-2">
          <NumberField settingKey="remoteHosts" label="Heavy jobs capacity" ariaLabel={`${name} heavy jobs capacity`} hint="Most heavy jobs that run on this machine at once." value={capacity} min={0} max={MACHINE_MAX}
            onCommit={value => save("remoteHosts", machines.map(([other, n]) => `${other}=${other === id ? value : n}`).join(","), `remoteHosts:${id}`)} {...field(`remoteHosts:${id}`)} />
          <NumberField key={`with-model:${id}:${inheritEpoch.get(id) ?? 0}`} settingKey="remoteHostsWithModel" label="Heavy jobs with a local model" ariaLabel={`${name} with model`} value={withModels.get(id) ?? capacity} min={0} max={MACHINE_MAX}
            hint={inherited ? `Capacity while a local model runs here. Inherits ${capacity} from heavy jobs capacity.` : "Capacity while a local model runs here."}
            onCommit={value => saveMap("remoteHostsWithModel", new Map(withModels).set(id, String(value)), `remoteHostsWithModel:${id}`)}
            action={inherited ? undefined : <Button type="button" size="sm" variant="ghost" aria-label={`Use heavy capacity for ${name}`} onMouseDown={event => event.preventDefault()}
              onClick={() => { const next = new Map(withModels); next.delete(id); void save("remoteHostsWithModel", writeMap(next, ","), `remoteHostsWithModel:${id}`).then(() => setInheritEpoch(current => new Map(current).set(id, (current.get(id) ?? 0) + 1))).catch(() => {}); }}>Use heavy capacity</Button>}
            {...field(`remoteHostsWithModel:${id}`)} />
          <TextField settingKey="deviceHosts" label="Model device" ariaLabel={`${name} model device`} hint="Name of the device that runs local models on this machine." value={device}
            check={text => { if (/[,=]/.test(text)) return "Use no commas or equals signs."; const owner = deviceHosts.get(text); return text && owner !== undefined && owner !== id ? `Already used for ${nameOf(owner)}.` : null; }}
            onCommit={text => { const next = new Map([...deviceHosts].filter(([, machine]) => machine !== id)); if (text) next.set(text, id); return saveMap("deviceHosts", next, `deviceHosts:${id}`); }} {...field(`deviceHosts:${id}`)} />
          <TextField settingKey="machineTools" label="Installed tools" ariaLabel={`${name} installed tools`} hint="Comma-separated list, for example go,docker." value={toolsByHost.get(id) ?? ""}
            check={text => /[;=]/.test(text) ? "Use no semicolons or equals signs." : null}
            onCommit={text => writeTools(id, text)} {...field(`machineTools:${id}`)} />
        </div>
      </div>;
    })}</div>
  </>;
  const observerSummary = `${observer ? `${observerTitle}${observerProject ? ` · ${observerProject}` : ""}` : "No observer"} · ${selected.length} of ${events.length} events on`;
  return <div className="max-w-2xl space-y-6">
    <p className="text-xs text-muted-foreground">Changes apply immediately.</p>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {view?.settingsWarnings?.map(message => <p key={message} role="alert" className="text-sm text-amber-700 dark:text-amber-400">{message}</p>)}
    <fieldset disabled={busy} aria-busy={busy} className="min-w-0 space-y-6">
      <SettingsSection title="This Mac" description="How many heavy jobs, local model runs and servers may hold a slot at once."><SettingsRowList>
        {number("heavyCapacity", "Heavy jobs capacity", 0, cores, `max ${cores} (CPU cores). Zero disables the pool.`)}
        {number("heavyCapacityWithModel", "Heavy jobs with a local model", 0, cores, "Reset follows heavy jobs capacity")}
        {number("modelHoldMinutes", "Model hold (minutes)", 1, 10080, "After this time heavy capacity returns to its high value")}
        {number("localModelCapacity", "Local model capacity (this Mac)", 0, data.maxima.localModelCapacity ?? 16, `max ${data.maxima.localModelCapacity ?? 16}. Zero disables the pool.`)}
        {number("serviceCapacity", "Servers (this Mac)", 0, data.maxima.serviceCapacity ?? 64, `Long-lived servers with a port (--pool service), outside heavy jobs. max ${data.maxima.serviceCapacity ?? 64}. Zero turns the pool off and drops its queue.`)}
      </SettingsRowList></SettingsSection>
      <SettingsSection title="Other machines" description="Threads there lease that machine; slots-run --spill runs heavy work there when this Mac is full."
        action={<div className="flex flex-wrap items-center gap-2">
          {String(values.remoteHosts ?? "") !== String(defaults.remoteHosts ?? "") && <ResetButton label="Other machines" onReset={() => apply("remoteHosts", null)} />}
          {addable.length > 0 && <Select value="" onValueChange={id => writeMachines([...machines, [id, 2]])}>
            <SelectTrigger aria-label="Add machine" className="w-44 max-w-full"><SelectValue placeholder="Add machine" /></SelectTrigger>
            <SelectContent>{addable.map(host => <SelectItem key={host.id} value={host.id}>{host.name ?? host.id}</SelectItem>)}</SelectContent>
          </Select>}
        </div>}>{machineList}</SettingsSection>
      <SettingsSection title="Machine check" description="Work starts only while this Mac has enough free memory and its load stays under the limit."><SettingsRowList>
        {number("memFreeMinPct", "Memory free minimum (%)", 0, 100, latest ? `now ${Math.round(latest.memFreePct)}% free` : "waiting for a machine reading", 0.1)}
        {number("loadMax", "Load limit", 0.1, cores, `max ${cores} (CPU cores)${latest ? ` · now ${latest.load1.toFixed(1)}` : ""}`, 0.1)}
        <Nested title="Advanced">{number("gateSamples", "Checks in a row", 1, 100)}{number("gateIntervalSeconds", "Seconds between checks", 1, 3600)}</Nested>
      </SettingsRowList></SettingsSection>
      {/* Open by default: per-event recipients are planned for this section. */}
      <Collapsible title="Observer and notifications" summary={observerSummary} open>
        <Row label="Observer thread" description="Receives manager notifications. Any project's session on this BB server or on a listed machine." error={fieldErrors.observerThreadId} errorId="observerThreadId-error">
          {observer ? <Button variant="link" className="h-auto min-w-0 max-w-full whitespace-normal p-0 text-left [overflow-wrap:anywhere]" onClick={() => navigate.toThread(observer)}>{observerTitle}{observerProject ? ` · ${observerProject}` : ""}</Button> : <span className="text-sm text-muted-foreground">None</span>}
          <Button size="sm" variant="outline" data-setting="observerThreadId" onClick={() => setPicking(true)}>Choose thread…</Button>{observer && <Button size="sm" variant="ghost" onClick={() => apply("observerThreadId", "")}>Clear</Button>}
        </Row>
        <Nested title={`Events · ${selected.length} of ${events.length} on`}>{events.map(([event, label, explanation]) => [
          <Row key={event} label={label} description={explanation} error={fieldErrors[`observerEvents:${event}`]}>
            <Switch data-setting="observerEvents" aria-label={label} checked={selected.includes(event)}
              onCheckedChange={checked => apply("observerEvents", (checked ? [...selected, event] : selected.filter(item => item !== event)).join(","), `observerEvents:${event}`)} />
          </Row>,
          event === "queue-wait" && number("observerQueueWaitMinutes", "Request wait threshold (minutes)", 1, 10080),
          event === "gate-hold" && number("observerGateHoldMinutes", "Machine busy threshold (minutes)", 1, 10080),
        ])}</Nested>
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
