import { wrapperRefusal, type AcquireClient } from "./wrapper-version.js";
import { placementTime } from "./placement-time.js";
import { explainUse, placementBrief } from "./reports.js";
import { dockerSample, dockerDesktopDescriptors, dockerHostView, evaluateDocker, dockerHealthModes, dockerHealthReasons, withObservation, DOCKER_HEALTH_INTERVAL, DOCKER_HEALTH_REMINDER, DOCKER_HEALTH_RETRY, type DockerHealth, type DockerHealthMode, type DockerSample, type DockerUnknownCode } from "./docker-health.js";
import { slotsHostContract, type DockerProbe } from "./host-contract.js";
import { randomInt } from "node:crypto";
import type { BbPluginApi, PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import * as os from "node:os";
import { sendOrAppend } from "./queued-notice";
import { registerRecoveryWait } from "./recovery-wait";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { DISK_RECLAIM_RESULTS, DEFAULT_SETTINGS, LOCAL_OVERRIDE_REASONS, SETUP_STEPS, isSetupError, INPUT_CLEANUP_RETRY_MS, type InputRecord, type InputCleanupResult, type InputPendingCode, type DiskReclaimResult, visiblePlaceEvent, USE_ID, LOCAL_MODEL_MAX, SERVICE_MAX, POOLS, SLOTS_CHANGED, type AuditEvent, type ObserverDelivery, type ObserverEvent, OBSERVER_EVENTS, type Effect, type Settings, type State, type Input, type Result, type RpcMethods, type HostSettings, SETTING_KEYS, type SettingKey, type SettingValues, type SettingsFormView, type SettingView, type WaitStatus } from "./contract.js";
import { apply, inputTransportSummary, mineStatus, waitStatus, capacityFor, deviceList, localModelReadiness, initialState, placementSummary, portCandidates, statusSnapshot, validateSettings, settingsFor, observerRecipient, voidedRuns, diskMinBytes, REMOTE_READING_MS } from "./core/index.js";
import { decidePresence, presenceHostContract, type Presence, type RawPresence } from "./presence.js";
import { placeKey, DiskStore, metrics, diskFreeBytes, probePort } from "./runtime.js";
import { inputs, inputRecordSchema, inputRootsSchema, parseObserverEvents, parseObserverEventThreads, formatObserverEventThreads, observerEventThreadsSchema, parseRemoteHosts, parseDockerRemote, dockerRemoteSchema, remoteLoadSchema, parseDeviceHosts, deviceHostsSchema, observerEventsSchema, remoteHostsSchema, machineToolsSchema, parseMachineTools, dropRetiredSettings, rpcContract, stateSchema } from "./schemas.js";
import { createWatcher } from "./watcher.js";
import { createOrphanManager, type HostApi, type ProbeLock } from "./orphan-manager.js";
import { decideWindow, type WindowResult } from "./window-check.js";
import type { OrphanMode, OrphanReport } from "./orphans.js";
import { realpath } from "node:fs/promises";
import { cardKey, registerCli } from "./cli.js";
import { readCpuSample, type CpuReading } from "./cpu-sample.js";
import { createCpuSampler } from "./cpu-sampler.js";
import { CPU_HOST_ID } from "./cpu-series.js";
import { CpuStore } from "./cpu-store.js";
import { RECOVER_TIMEOUT_TEXT, recoverHostCallMs, recoverServerMs, type MirrorRecoverInput, type MirrorRecoverOutput } from "./mirror-recover-schema.js";

/** How long a reported wait for a work mirror stands without another report; slots-run reports every 15 seconds. */
const MIRROR_WAIT_TTL_MS = 90_000;

export function formatNotification(message: import("./contract.js").NotificationMessage): string {
  return [`\`${message.title}\``, ...message.lines.map(line => line.label ? `- ${line.label}: ${line.value}` : line.value), ...(message.hint ? [message.hint] : [])].join("\n");
}

export interface Runtime {
  now: () => number;
  cores: () => number;
  totalMemory: () => number;
  metrics: typeof metrics;
  /** Free bytes where the work mirrors live; read on its own when the memory probe fails. */
  diskFree?: () => Promise<number | null>;
  probePort: typeof probePort;
  store?: DiskStore;
  dockerSample?: typeof dockerSample;
  dockerDesktopDescriptors?: typeof dockerDesktopDescriptors;
  watchCollector?: Parameters<typeof createWatcher>[0]["collector"];
  realpath?: Parameters<typeof createWatcher>[0]["realpath"];
  /** Monotonic clock for presence sample ages. */
  monotonic: () => number;
  /** One machine's presence probe; defaults to this plugin's host entry on that machine. */
  presence?: (hostId: string) => Promise<RawPresence>;
  /** Process probe, signal and cleanup of one machine; default is this plugin's host entry on it. */
  orphanHost?: HostApi;
  orphanProbeLock?: ProbeLock;
  orphanSleep?: (ms: number) => Promise<void>;
  /** One machine's Docker health probe; defaults to this plugin's host entry on that machine. */
  dockerProbe?: (hostId: string, input: { profile: string; prefix: string }, signal: AbortSignal) => Promise<DockerProbe>;
  /** One machine's CPU counters; defaults to a read in this process for this Mac and the host entry's `cpuSample` elsewhere. */
  cpuRead?: (hostId: string, signal: AbortSignal) => Promise<CpuReading>;
  cpuStore?: CpuStore;
  /** Waits in the CPU sampler's loop; tests replace it to run minutes without waiting. */
  cpuSleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** One machine's removal of a use's carried input copy; defaults to this plugin's host entry on that machine. */
  inputCleanup?: (hostId: string, input: { useId: string }, signal: AbortSignal) => Promise<{ result: InputCleanupResult }>;
  /** One machine's removal of old work mirrors for free disk; defaults to this plugin's host entry on that machine. */
  reclaimDisk?: (hostId: string, input: { minFreeBytes: number }, signal: AbortSignal) => Promise<{ result: DiskReclaimResult; removed: number; freedBytes: number; freeBefore?: number; freeAfter?: number }>;
  /** One machine's recovery step for an unreturned work mirror; defaults to this plugin's host entry on that machine. */
  mirrorRecover?: (hostId: string, input: MirrorRecoverInput, signal: AbortSignal) => Promise<MirrorRecoverOutput>;
}
/** `waitStatus` is the CLI's own poll of one request: no RPC method or agent tool. */
export type Invoke = (method: keyof RpcMethods | "waitStatus", params: unknown, defaultHost?: boolean, client?: AcquireClient, signal?: AbortSignal, caller?: string) => Promise<Result<unknown>>;
export const accountingInventory = (source: State, hostId: string) => source.leases.filter(l => l.hostId === hostId).map(l => ({ id: l.id, pool: l.pool, holderThreadId: l.holderThreadId, uses: (l.uses ?? []).map(u => ({ id: u.id, threadId: u.threadId })).sort((a, b) => a.id.localeCompare(b.id)) })).sort((a, b) => a.id.localeCompare(b.id));
export function changedAccountingHosts(before: State, after: State, effects: Effect[]): string[] {
  const signature = (source: State, host: string) => JSON.stringify(accountingInventory(source, host).map(l => ({ ...l, uses: l.uses.map(u => u.id) })));
  const granted = new Set(effects.flatMap(e => e.type === "audit" && e.event.type === "grant" && e.event.hostId ? [e.event.hostId] : []));
  const hosts = new Set([...before.leases.map(l => l.hostId), ...after.leases.map(l => l.hostId), ...granted]);
  return [...hosts].filter(host => signature(before, host) !== signature(after, host) || granted.has(host));
}

export default function plugin(bb: BbPluginApi) { return register(bb); }
export async function register(bb: BbPluginApi, overrides: Partial<Runtime> = {}) {
  const runtime: Runtime = { now: Date.now, metrics, probePort, monotonic: () => performance.now(),
    cores: () => os.availableParallelism?.() ?? os.cpus().length,
    totalMemory: os.totalmem, ...overrides };
  const cores = Math.max(1, runtime.cores());
  const heavyDefault = Math.max(1, Math.min(Math.floor(cores / 4), Math.floor(runtime.totalMemory() / (16 * 1024 ** 3))));
  let settingsWarnings: string[] = [];
  let localHostId = "";
  /** Connection and display name of other machines, refreshed on the sampler tick. */
  const hostInfo = new Map<string, { connected: boolean; name: string | null }>();
  /** Other bb machines for the settings picker, refreshed on the sampler tick; empty when listing fails. */
  let knownHosts: { id: string; name: string | null; connected: boolean }[] = [];
  let hostsReady: Promise<void> = Promise.resolve();
  const dockerClockSkewLimitDefault = 20;
  const dockerClockSkewLimit = {
    type: "number", label: "Docker clock skew limit (ms)",
    description: "Largest Docker VM clock skew from the host, in either direction, for remote jobs that opt in; the whole measured range must fit. Skew within the limit is not zero, so a database comparing its now() with host times can still see up to this much. Defaults to 20 ms.",
    experimental_schema: z.number().int().min(1),
  } satisfies PluginSettingDescriptor;
  const dockerClockResync = { type: "select", label: "Docker clock resync", description: "When the remote Docker clock is out of range, step that machine's Colima VM clock once and check again before running there.", options: ["on", "off"] } satisfies PluginSettingDescriptor;
  /** Native (bb) setting like the Docker clock fields, so `bb plugin config slots` lists it and the config file never carries it: an older build parses that file strictly. */
  const diskFreeMinGbField = { type: "number", label: "Disk free minimum", description: `Minimum free disk, in GB, a machine needs to take new heavy work: the volume holding \`~/.bb-slots/work\` is measured on every machine. Below it the machine gets no new heavy runs until readings recover, and old work mirrors are removed early. Zero turns the check off.`, experimental_schema: z.number().int().min(0).max(10000) } satisfies PluginSettingDescriptor;
  const descriptors = {
    dockerClockSkewLimitMs: { ...dockerClockSkewLimit, default: dockerClockSkewLimitDefault },
    dockerClockResync: { ...dockerClockResync, default: "on" },
    watchPolicy: { type: "select", label: "Load watch", options: ["off", "warn"], default: "warn" },
    watchCores: { type: "number", label: "Watch cores", default: Math.min(3, Math.max(1, cores - 1)), experimental_schema: z.number().min(1).max(cores) },
    watchWindowSeconds: { type: "number", label: "Watch window seconds", default: 120, experimental_schema: z.number().int().min(60).max(900) },
    idleLeaseMinutes: { type: "number", label: "Idle lease minutes", default: 30, experimental_schema: z.number().int().min(10).max(240) },
    heavyCapacity: { type: "number", label: "Heavy jobs", description: `Default ${heavyDefault} · max ${cores} (CPU cores). Zero disables the pool.`, default: heavyDefault, experimental_schema: z.number().int().min(0).max(cores, `Heavy capacity cannot exceed ${cores} CPU cores`) },
    heavyCapacityWithModel: { type: "number", label: "Heavy jobs with a local model", default: -1, experimental_schema: z.number().int().min(0).max(cores) },
    remoteHostsWithModel: { type: "string", label: "Other machines with a local model", default: "", experimental_schema: remoteHostsSchema },
    deviceHosts: { type: "string", label: "Model devices and machines", default: "", experimental_schema: deviceHostsSchema },
    modelHoldMinutes: { type: "number", label: "Model hold minutes", default: 60, experimental_schema: z.number().int().min(1).max(10080) },
    localModelCapacity: { type: "number", label: "Local model", description: `Default 1 · max ${LOCAL_MODEL_MAX}. Zero disables the pool.`, default: 1, experimental_schema: z.number().int().min(0).max(LOCAL_MODEL_MAX, `Local model capacity cannot exceed ${LOCAL_MODEL_MAX}`) },
    serviceCapacity: { type: "number", label: "Servers", description: `Long-lived servers with a port on this Mac (\`--pool service\`), outside the heavy capacity and without the machine check. Default 8 · max ${SERVICE_MAX}. Zero turns the pool off and drops its queue.`, default: 8, experimental_schema: z.number().int().min(0).max(SERVICE_MAX, `Service capacity cannot exceed ${SERVICE_MAX}`) },
    memFreeMinPct: { type: "number", label: "Memory free minimum", description: `Minimum percentage of free memory required to start work.`, default: 20, experimental_schema: z.number().min(0).max(100) },
    diskFreeMinGb: { ...diskFreeMinGbField, default: 20 },
    loadMax: { type: "number", label: "Load limit", description: `Default and max ${cores} (CPU cores). Lower this to reserve machine capacity.`, default: cores, experimental_schema: z.number().positive().max(cores, `Load limit cannot exceed ${cores} CPU cores`) },
    gateSamples: { type: "number", label: "Checks in a row", description: `Consecutive passing readings required before automatic grants.`, default: 2, experimental_schema: z.number().int().min(1).max(100) },
    gateIntervalSeconds: { type: "number", label: "Seconds between checks", description: `Time between machine readings while work is waiting.`, default: 15, experimental_schema: z.number().int().min(1).max(3600) },
    leaseTtlMinutes: { type: "number", label: "Lease time", description: `Base lease time in minutes; estimates may extend it.`, default: 30, experimental_schema: z.number().int().min(2).max(10080) },
    maxEstimateMinutes: { type: "number", label: "Longest estimate", description: `Requests with a longer estimate are refused; also caps how far an estimate extends a lease.`, default: 720, experimental_schema: z.number().int().min(10).max(10080) },
    heartbeatIntervalMinutes: { type: "number", label: "Heartbeat interval", description: `Minutes before expiry to warn an idle holder; must be below lease time.`, default: 10, experimental_schema: z.number().int().min(1).max(10079) },
    observerProjectId: { type: "string", label: "Observer project", description: "Use the Work Board manager of this bb project; empty uses the fallback thread.", default: "", experimental_schema: z.string().trim().max(200) },
    observerThreadId: { type: "string", label: "Observer", description: `Session receiving manager notifications; leave empty for none.`, default: "", experimental_schema: z.string().max(200) },
    observerEventThreads: { type: "string", label: "Observer recipients by event", description: `event=thread_id, comma-separated: a thread receiving that kind of notification instead of the observer; empty sends every kind to the observer.`, default: "", experimental_schema: observerEventThreadsSchema },
    observerEvents: { type: "string", label: "Observer events", description: `Comma-separated event names; empty disables notifications.`, default: DEFAULT_SETTINGS.observerEvents.join(","), experimental_schema: observerEventsSchema },
    portFrom: { type: "number", label: "Ports from", description: `First port available for development servers.`, default: 41000, experimental_schema: z.number().int().min(1).max(65535) },
    portTo: { type: "number", label: "Ports to", description: `Last port available; must be at least the first port.`, default: 41099, experimental_schema: z.number().int().min(1).max(65535) },
    remoteHosts: { type: "string", label: "Other machines", description: `bb host id=heavy capacity, comma-separated (e.g. host_example=4). Threads there may lease; \`slots-run --spill\` may run heavy work there. Its machine check is its latest presence probe (memory, load), closed when older than a minute; empty means this Mac only.`, default: "", experimental_schema: remoteHostsSchema },
    machineTools: { type: "string", label: "Installed tools", default: "", experimental_schema: machineToolsSchema },
    heavyCapacityAway: { type: "number", label: "Heavy jobs while away", description: `This Mac's heavy capacity after awayMinutes without input (or with the display asleep) and no media playing. Unset follows heavy jobs.`, default: -1, experimental_schema: z.number().int().min(0).max(cores) },
    loadMaxAway: { type: "number", label: "Load limit while away", description: `This Mac's load limit while away. Unset follows the load limit.`, default: -1, experimental_schema: z.number().positive().max(cores) },
    remoteHostsAway: { type: "string", label: "Other machines while away", description: `host_id=heavy capacity while the owner is away from that machine.`, default: "", experimental_schema: remoteHostsSchema },
    remoteLoadMax: { type: "string", label: "Other machines' load limit", description: `host_id=load limit; unset uses that machine's core count.`, default: "", experimental_schema: remoteLoadSchema },
    remoteLoadMaxAway: { type: "string", label: "Other machines' load limit while away", description: `host_id=load limit while away; unset follows that machine's load limit.`, default: "", experimental_schema: remoteLoadSchema },
    awayMinutes: { type: "number", label: "Away after minutes", description: `Minutes without keyboard or mouse input before a machine counts as away.`, default: 10, experimental_schema: z.number().int().min(1).max(1440) },
    inputTransport: { type: "select", label: "Carry inputs to other machines", description: "Operator opt-in. `slots-run --git --input <path>` then carries read-only files from the caller's export folder in its thread storage (or an approved input folder) to the machine that runs the command, and removes them after the run. Off keeps the earlier placement; copies already delivered are still removed.", options: ["off", "on"], default: "off", experimental_schema: z.enum(["off", "on"]) },
    inputRoots: { type: "string", label: "Approved input folders", description: "Absolute folders, comma-separated, besides each thread's own `slots-inputs` folder, that carried inputs may come from. Keep them for staging copies only: never a home folder, a temporary folder or one with secrets.", default: "", experimental_schema: inputRootsSchema },
    grantMode: { type: "select", label: "Grant mode", description: `Automatic grants follow queue order and passing checks; manual grants wait for the manager.`, options: ["auto", "manual"], experimental_optionLabels: { auto: "Automatic", manual: "Manual (manager grants)" }, default: "auto" },
  } satisfies Record<string, PluginSettingDescriptor>;
  const dockerSettings = {
    dockerHealthMode: { type: "select", label: "Docker health mode", options: [...dockerHealthModes], default: "off" },
    dockerHealthEnterPct: { type: "number", label: "Docker file-table hold threshold (%)", default: 70, experimental_schema: z.number().positive().max(100) },
    dockerHealthRecoverPct: { type: "number", label: "Docker file-table recovery threshold (%)", default: 60, experimental_schema: z.number().positive().lt(100) },
    dockerHealthSocket: { type: "string", label: "Local Docker Unix socket path", default: "" },
    dockerHealthTestPrefix: { type: "string", label: "Docker test container name prefix", default: "", experimental_schema: z.string().regex(/^[A-Za-z0-9_.-]*$/).max(64) },
    dockerHealthRemote: { type: "string", label: "Docker health of other machines (host ID=mode:Colima profile[:test prefix])", default: "", experimental_schema: dockerRemoteSchema },
    dockerHealthManagers: { type: "string", label: "Docker health project managers (project ID=thread ID)", default: "", experimental_schema: z.string().regex(/^(?:proj_[A-Za-z0-9_-]+=thr_[A-Za-z0-9_-]+(?:,proj_[A-Za-z0-9_-]+=thr_[A-Za-z0-9_-]+)*)?$/) },
  } satisfies Record<string, PluginSettingDescriptor>;
  const orphanSettings = {
    orphanMode: { type: "select", label: "Orphan sweep", description: "report (default): find processes of finished slots-run uses and only report them; off: no registrations or checks. This release never stops a process or removes a file.", options: ["off", "report"], default: "report" },
  } satisfies Record<string, PluginSettingDescriptor>;
  const cpuSettings = {
    cpuSampling: { type: "select", label: "CPU series", description: "on (default): record each machine's whole-system CPU use once a minute (this Mac and the machines in remoteHosts), read with `bb slots cpu`; off: stop sampling. Records already stored stay until they are seven days old.", options: ["on", "off"], default: "on" },
  } satisfies Record<string, PluginSettingDescriptor>;
  const nativeSettings = bb.settings.define({ ...dockerSettings, ...orphanSettings, ...cpuSettings, machineTools: descriptors.machineTools, dockerClockSkewLimitMs: dockerClockSkewLimit, dockerClockResync, diskFreeMinGb: diskFreeMinGbField, preferHost: { type: "string", label: "Preferred heavy host", description: "Configured host ID to try first for portable heavy work; empty keeps the default order.", default: "" } });
  let native = await nativeSettings.get();
  nativeSettings.onChange(next => {
    const diskChanged = next.diskFreeMinGb !== native.diskFreeMinGb;
    native = next;
    // `bb plugin config slots set diskFreeMinGb` reaches the engine like a write through `bb slots config`: the next pass reads it, and turning the check off lifts every hold now.
    if (diskChanged && initialized) void serial(async () => { settings = await getSettings(); await clearDiskHolds(); }).catch(error => { if (!disposed) bb.log.warn(`Slots disk setting change failed: ${String(error)}`); });
    bb.realtime.publish(SLOTS_CHANGED, { at: runtime.now() });
  });
  const defaults = Object.fromEntries(SETTING_KEYS.map(key => [key, descriptors[key].default])) as SettingValues;
  const store = runtime.store ?? new DiskStore(dirname(bb.storage.database().name));
  const rawConfig = await store.loadConfig();
  const configSchema = z.object({ version: z.literal(1), values: z.partialRecord(z.enum(SETTING_KEYS), z.union([z.number(), z.string()])) }).strict();
  let explicit = rawConfig === undefined ? {} : configSchema.parse(dropRetiredSettings(rawConfig)).values;
  const readValues = () => ({ ...defaults, ...explicit, machineTools: native.machineTools, dockerClockSkewLimitMs: native.dockerClockSkewLimitMs ?? dockerClockSkewLimitDefault, dockerClockResync: native.dockerClockResync ?? "on", diskFreeMinGb: native.diskFreeMinGb ?? (explicit.diskFreeMinGb as number | undefined) ?? defaults.diskFreeMinGb }) as Awaited<ReturnType<typeof effectiveValues>>;
  function effectiveValues() { return Object.fromEntries(SETTING_KEYS.map(key => [key, descriptors[key].default])) as {
    watchPolicy: "off" | "warn"; watchCores: number; watchWindowSeconds: number; idleLeaseMinutes: number;
    heavyCapacity: number; heavyCapacityWithModel: number; serviceCapacity: number; remoteHostsWithModel: string; deviceHosts: string; modelHoldMinutes: number; localModelCapacity: number; memFreeMinPct: number; diskFreeMinGb: number; loadMax: number; gateSamples: number;
    gateIntervalSeconds: number; leaseTtlMinutes: number; maxEstimateMinutes: number; heartbeatIntervalMinutes: number; observerThreadId: string; observerProjectId: string; observerEventThreads: string;
    observerEvents: string; portFrom: number; portTo: number; grantMode: string; remoteHosts: string; machineTools: string;
    heavyCapacityAway: number; loadMaxAway: number; remoteHostsAway: string; remoteLoadMax: string; remoteLoadMaxAway: string; awayMinutes: number; dockerClockSkewLimitMs: number; dockerClockResync: string;
    inputTransport: string; inputRoots: string;
  }; }
  function validateField(key: SettingKey, value: unknown, stored = false) {
    const descriptor = descriptors[key];
    if ("experimental_schema" in descriptor) descriptor.experimental_schema.parse(stored && typeof value === "number" ? key === "localModelCapacity" ? Math.min(value, LOCAL_MODEL_MAX) : key === "heavyCapacity" || key === "loadMax" || key === "watchCores" || key === "heavyCapacityAway" || key === "loadMaxAway" ? Math.min(value, cores) : value : value);
    else if (typeof value !== "string" || !descriptor.options.includes(value)) throw new Error("Invalid grant mode");
    return value as number | string;
  }
  for (const key of SETTING_KEYS) if (explicit[key] !== undefined) validateField(key, explicit[key], true);
  /** Settings that only choose who is told about an event and when; saving them never re-evaluates the engine's runtime state. */
  const NOTICE_ONLY_KEYS = new Set<string>(["observerThreadId", "observerProjectId", "observerEventThreads", "observerEvents"]);
  async function persistConfig(patch: Partial<SettingValues>, unset: SettingKey[] = []) {
    const next = { ...explicit };
    for (const key of SETTING_KEYS) if (patch[key] !== undefined) next[key] = validateField(key, patch[key]);
    for (const key of unset) delete next[key];
    resolveSettings({ ...readValues(), ...next, ...Object.fromEntries(unset.map(key => [key, defaults[key]])) } as ReturnType<typeof readValues>);
    // Native fields live in bb settings, not config.json; the clock fields matter only to the wrapper, so changing just them skips the engine.
    const nativeKeys = (["machineTools", "dockerClockSkewLimitMs", "dockerClockResync", "diskFreeMinGb"] as const).filter(key => patch[key] !== undefined || unset.includes(key));
    const nativePatch = Object.fromEntries(nativeKeys.map(key => [key, unset.includes(key) ? null : key === "dockerClockSkewLimitMs" || key === "diskFreeMinGb" ? Number(patch[key]) : String(patch[key])]));
    if (nativeKeys.length && !nativeKeys.includes("machineTools") && !nativeKeys.includes("diskFreeMinGb") && Object.keys(patch).length + unset.length === nativeKeys.length) {
      native = await nativeSettings.experimental_set(nativePatch);
      return;
    }
    for (const key of nativeKeys) delete next[key];
    await store.saveConfig(next);
    if (nativeKeys.length) {
      try {
        native = await nativeSettings.experimental_set(nativePatch);
      } catch (error) {
        await store.saveConfig(explicit);
        throw error;
      }
    }
    explicit = next;
    settings = await getSettings();
    if (initialized && (patch.observerProjectId !== undefined || unset.includes("observerProjectId") || patch.observerThreadId !== undefined || unset.includes("observerThreadId"))) void refreshObserver();
    // Who is told about an event changes no measurement: a gate streak, a watcher episode or an idle timer must survive such a write.
    const touched = [...Object.keys(patch), ...unset];
    if (initialized && !touched.every(key => NOTICE_ONLY_KEYS.has(key))) await transition({ type: "restored" });
    if (initialized && touched.includes("diskFreeMinGb")) await clearDiskHolds();
    bb.realtime.publish(SLOTS_CHANGED, { at: runtime.now() });
  }
  /** Turning the disk threshold off lifts every hold at once, with no notice and without a probe. */
  async function clearDiskHolds() {
    for (const [hostId, h] of Object.entries(state.hosts)) if (h.diskHold && diskMinBytes(settingsFor(settings, hostId)) <= 0) await transition({ type: "diskClear", hostId });
  }
  function settingView(key: SettingKey): SettingView {
    const view = formView();
    return { key, value: view.values[key], default: key === "heavyCapacityWithModel" || key === "heavyCapacityAway" ? view.values.heavyCapacity : key === "loadMaxAway" ? view.values.loadMax : defaults[key], ...(view.maxima[key] !== undefined ? { max: view.maxima[key] } : {}), set: view.setKeys.includes(key) };
  }
  function formView(): SettingsFormView {
    return { values: { ...readValues(), heavyCapacity: settings.capacities.heavy, heavyCapacityWithModel: settings.withModel ?? settings.capacities.heavy, heavyCapacityAway: settings.heavyAway ?? settings.capacities.heavy, loadMax: settings.loadMax, loadMaxAway: settings.loadMaxAway ?? settings.loadMax, watchCores: settings.watchCores }, defaults: { ...defaults, heavyCapacityWithModel: settings.capacities.heavy, heavyCapacityAway: settings.capacities.heavy, loadMaxAway: settings.loadMax },
      maxima: { watchCores: cores, heavyCapacityAway: cores, loadMaxAway: cores, awayMinutes: 1440, watchWindowSeconds: 900, idleLeaseMinutes: 240, heavyCapacity: cores, heavyCapacityWithModel: cores, modelHoldMinutes: 10080, loadMax: cores, localModelCapacity: LOCAL_MODEL_MAX, memFreeMinPct: 100, diskFreeMinGb: 10000, gateSamples: 100, gateIntervalSeconds: 3600, leaseTtlMinutes: 10080, maxEstimateMinutes: 10080, heartbeatIntervalMinutes: 10079, portFrom: 65535, portTo: 65535, serviceCapacity: SERVICE_MAX }, setKeys: [...Object.keys(explicit), ...(native.dockerClockSkewLimitMs === undefined ? [] : ["dockerClockSkewLimitMs"]), ...(native.dockerClockResync === undefined ? [] : ["dockerClockResync"]), ...(native.diskFreeMinGb === undefined ? [] : ["diskFreeMinGb"])] as SettingKey[], cores, heavyDefault, hosts: knownHosts };
  }
  const getSettings = async (): Promise<Settings> => {
    const current = readValues();
    const settings = resolveSettings(current);
    settingsWarnings = [
      ...(current.loadMax > cores ? [`Saved load limit ${current.loadMax} exceeds ${cores} CPU cores; using ${cores}.`] : []),
      ...(current.watchCores > cores ? [`Saved watch threshold ${current.watchCores} exceeds ${cores} CPU cores; using ${cores}.`] : []),
      ...(current.heavyCapacity > cores ? [`Saved heavy capacity ${current.heavyCapacity} exceeds ${cores} CPU cores; using ${cores}.`] : []),
      ...(current.localModelCapacity > LOCAL_MODEL_MAX ? [`Saved local model capacity ${current.localModelCapacity} exceeds ${LOCAL_MODEL_MAX}; using ${LOCAL_MODEL_MAX}.`] : []),
    ];
    return settings;
  };
  function resolveSettings(values: ReturnType<typeof readValues>): Settings {
    const settings: Settings = {
      watchPolicy: values.watchPolicy, watchCores: Math.min(values.watchCores, cores), watchWindowSeconds: values.watchWindowSeconds, idleLeaseMinutes: values.idleLeaseMinutes,
      capacities: { heavy: Math.min(values.heavyCapacity, cores), "local-model": Math.min(values.localModelCapacity, LOCAL_MODEL_MAX), service: values.serviceCapacity },
      memFreeMinPct: values.memFreeMinPct, diskFreeMinGb: values.diskFreeMinGb, loadMax: Math.min(values.loadMax, cores), gateSamples: values.gateSamples,
      gateIntervalMs: values.gateIntervalSeconds * 1000, leaseTtlMs: values.leaseTtlMinutes * 60000, maxEstimateMs: values.maxEstimateMinutes * 60000,
      heartbeatIntervalMs: values.heartbeatIntervalMinutes * 60000, observerThreadId: values.observerThreadId.trim() || null,
      observerEventThreads: parseObserverEventThreads(values.observerEventThreads),
      observerEvents: parseObserverEvents(values.observerEvents),
      withModel: values.heavyCapacityWithModel < 0 ? Math.min(values.heavyCapacity, cores) : Math.min(values.heavyCapacityWithModel, cores),
      ...(values.heavyCapacityAway < 0 ? {} : { heavyAway: Math.min(values.heavyCapacityAway, cores) }), ...(values.loadMaxAway < 0 ? {} : { loadMaxAway: Math.min(values.loadMaxAway, cores) }), deviceHosts: parseDeviceHosts(values.deviceHosts), modelHoldMinutes: values.modelHoldMinutes,
      primaryHostId: localHostId || undefined, preferHost: native.preferHost.trim() || undefined, machineTools: parseMachineTools(values.machineTools),
      portRange: { from: values.portFrom, to: values.portTo }, grantMode: values.grantMode as Settings["grantMode"], hosts: {},
    };
    // Other machines reuse these settings with their own heavy capacity; their check is their latest probe reading.
    const { hosts: _, heavyAway: _away, loadMaxAway: _loadAway, ...base } = settings;
    const away = new Map(parseRemoteHosts(values.remoteHostsAway)), load = new Map(parseRemoteHosts(values.remoteLoadMax)), loadAway = new Map(parseRemoteHosts(values.remoteLoadMaxAway));
    for (const [hostId, heavy] of parseRemoteHosts(values.remoteHosts)) if (hostId !== localHostId) {
      const loadMax = load.get(hostId) ?? presence.get(hostId)?.cores ?? base.loadMax;
      settings.hosts[hostId] = { ...base, capacities: { heavy, "local-model": 0 }, withModel: new Map(parseRemoteHosts(values.remoteHostsWithModel)).get(hostId) ?? heavy, gated: false, connected: hostInfo.get(hostId)?.connected ?? false, tools: parseMachineTools(values.machineTools)[hostId] ?? [],
        loadMax, ...(away.has(hostId) ? { heavyAway: away.get(hostId) } : {}), ...(loadAway.has(hostId) ? { loadMaxAway: loadAway.get(hostId) } : {}) };
    }
    const error = validateSettings(settings);
    if (error) throw new Error(error);
    return settings;
  }
  let projectSettings = await bb.storage.kv.get<Record<string, "auto" | "local">>("placement-v1") ?? {};
  const projectGet = async (projectId: string) => {
    if (!(await bb.sdk.projects.list()).some(p => p.id === projectId)) throw new Error("Unknown project");
    return { placement: projectSettings[projectId] ?? "auto" };
  };
  let projectWrites: Promise<unknown> = Promise.resolve();
  const projectSet = (projectId: string, value: "auto" | "local") => {
    const write = projectWrites.then(async () => {
      await projectGet(projectId);
      const next = { ...projectSettings, [projectId]: value };
      await bb.storage.kv.set("placement-v1", next); projectSettings = next;
      return { placement: value };
    });
    projectWrites = write.catch(() => {});
    return write;
  };
  /** Latest presence per machine; `at` is the monotonic start of its probe request. */
  const presence = new Map<string, Presence & { at: number; cores?: number }>();
  let settings = await getSettings();
  let state: State = initialState();
  const acctRev = new Map<string, number>();
  let dataDir = "";
  let initialized = false;
  let markReady!: () => void;
  const readiness = new Promise<void>(resolve => { markReady = resolve; });
  const DAY = 86_400_000;
  /** `place` events of the last 24 h for status, keyed so a replayed copy counts once; rebuilt from disk at start. */
  const dayPlaces = new Map<string, AuditEvent>();
  const remember = (event: AuditEvent) => { dayPlaces.set(placeKey(event), event); };
  const dropOldPlaces = (now: number) => { for (const [key, event] of dayPlaces) if (event.at < now - DAY) dayPlaces.delete(key); };
  /** Keys of outbox events the audit files already hold, so writing the outbox does not repeat them. */
  const persisted = new Set<string>();
  let disposed = false;
  const titles = new Map<string, { until: number; value: Promise<string> }>();
  // In memory only: the uses whose run waits for its work mirror. The wrapper repeats the report, so one that stops expires.
  const mirrorWaits = new Map<string, { since: number; until: number }>();
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(() => { if (disposed) throw new Error("Slots unloaded"); return fn(); });
    queue = next.catch(() => {}); return next;
  }
  class DeadlineError extends Error {}
  async function deadline<T>(promise: Promise<T>, ms = 10000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeadlineError("SDK call timed out")), ms); })]); }
    finally { clearTimeout(timer); }
  }
  const managerSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("assigned"), tracker: z.object({ id: z.string(), name: z.string(), url: z.string() }), manager: z.object({ threadId: z.string().min(1) }) }),
    z.object({ status: z.literal("unavailable"), reason: z.enum(["tracker_not_linked", "tracker_ambiguous", "manager_not_set", "manager_archived", "manager_deleted", "manager_other_project", "manager_unverified"]), tracker: z.object({ id: z.string(), name: z.string(), url: z.string() }).nullable() }),
  ]);
  async function projectManager(projectId: string) {
    try { return await deadline(bb.sdk.plugins.callRpc({ pluginId: "work-board", method: "projectManager.v1", input: { bbProjectId: projectId }, outputSchema: managerSchema, signal: AbortSignal.timeout(2500) }), 2500); }
    catch { return null; }
  }
  async function effectiveObserver() {
    const projectId = readValues().observerProjectId.trim();
    const fallback = settings.observerThreadId;
    const result = projectId ? await projectManager(projectId) : null;
    return { projectId, threadId: result?.status === "assigned" ? result.manager.threadId : fallback, source: result?.status === "assigned" ? "manager" as const : "fallback" as const, tracker: result?.tracker ?? null };
  }
  let observerSnapshot = settings.observerThreadId;
  let observerRefresh = 0;
  async function refreshObserver() {
    const generation = ++observerRefresh;
    const route = await effectiveObserver();
    if (generation === observerRefresh && route.projectId === readValues().observerProjectId.trim()) observerSnapshot = route.threadId;
  }
  await refreshObserver();
  const ADMIN_TOOLS = new Set<string>(["setCapacity", "grant", "revoke", "prioritize", "observer", "config", "clockRelease"]);
  const noticeRoutes = new WeakMap<object, { settings: Settings; signature: string }>();
  const routeSignature = () => JSON.stringify([readValues().observerProjectId, settings.observerThreadId, settings.observerEvents, settings.observerEventThreads]);
  const withObserver = (observerThreadId: string | null): Settings => ({ ...settings, observerThreadId, hosts: Object.fromEntries(Object.entries(settings.hosts).map(([id, host]) => [id, { ...host, observerThreadId }])) });
  /** Stands for the Work Board manager while the engine finds out whether anything goes to the general observer at all. */
  const UNRESOLVED_OBSERVER = "unresolved-work-board-observer";
  /**
   * Runs the pure engine and asks Work Board for the manager only when a notice goes to the general observer, so renewals and quiet
   * samples never wait for it. `run` must be repeatable: a run that needs the manager is discarded and made again with the answer.
   */
  async function routedApply(input: Input, run: (routed: Settings) => ReturnType<typeof apply>) {
    if (!readValues().observerProjectId.trim() || !settings.observerEvents.some(event => !settings.observerEventThreads?.[event])) return { routed: settings, change: run(settings) };
    // A change of observer names the current one itself, not through a notice.
    if (input.type !== "observer") {
      const change = run(withObserver(UNRESOLVED_OBSERVER));
      if (!change.effects.some(effect => effect.type === "notify" && effect.observer?.via === "general-observer")) return { routed: settings, change };
    }
    const routed = withObserver((await effectiveObserver()).threadId);
    return { routed, change: run(routed) };
  }
  /** The last 50 copies sent to observer recipients, newest first; also in the audit files. */
  let deliveries: AuditEvent[] = [];
  async function recordDelivery(hostId: string, delivery: ObserverDelivery) {
    const event: AuditEvent = { seq: 0, at: runtime.now(), type: "observer-delivery", hostId, delivery };
    deliveries = [event, ...deliveries].slice(0, 50);
    try { await store.audit(event); } catch (error) { bb.log.warn(`Slots delivery record failed: ${String(error)}`); }
    bb.realtime.publish(SLOTS_CHANGED, { at: runtime.now() });
  }
  async function sendNotification(effect: Extract<Effect, { type: "notify" }>) {
    let error: unknown;
    // An observer copy goes out only while its route still names this recipient; asked again right before the write, after the queue lookup.
    const route = noticeRoutes.get(effect);
    const proceed = () => !effect.observer || (route ? route.signature === routeSignature() && observerRecipient(settingsFor(route.settings, effect.observer.hostId), effect.observer.event)?.threadId === effect.threadId : observerRecipient(settingsFor(settings, effect.observer.hostId), effect.observer.event)?.threadId === effect.threadId);
    try {
      const text = formatNotification(effect);
      if (!await sendOrAppend(bb, { threadId: effect.threadId, text, guard: deadline, proceed })) return;
    } catch (caught) { error = caught; bb.log.warn(`Slots notify ${effect.threadId} failed: ${String(caught)}`); }
    // The one point every observer copy passes, the watcher's included; a copy the watcher suppressed never gets here.
    if (effect.observer) await recordDelivery(effect.observer.hostId, { event: effect.observer.event, recipient: effect.threadId, via: effect.observer.via, result: error === undefined ? "sent" : "failed", ...(error === undefined ? {} : { error: String(error).slice(0, 200) }) });
  }
  async function transition(input: Input, manualSample = false, verified = new Set<string>(), pending: Extract<Effect, { type: "notify" }>[] = [], away?: Record<string, number>) {
    if (input.type === "threadEnded") titles.delete(input.threadId);
    const shortAway = Object.fromEntries([...presence].flatMap(([hostId, reading]) => reading.away ? [[hostId, reading.at]] : []));
    const { routed, change } = await routedApply(input, routed => apply(state, input, { now: runtime.now(), settings: manualSample ? { ...routed, grantMode: "manual" } : routed, hostNames: hostNames(), ...(away ? { away: { samples: away, clock: runtime.monotonic } } : {}), shortAway: { samples: shortAway, clock: runtime.monotonic } }));
    const signature = routeSignature();
    if (!change.result.ok) return change.result;
    const serialized = JSON.stringify(change.state);
    const changed = serialized !== store.lastSaved;
    if (changed) await store.save(serialized);
    const changedHosts = changedAccountingHosts(state, change.state, change.effects);
    state = change.state;
    for (const host of changedHosts) acctRev.set(host, (acctRev.get(host) ?? 0) + 1);
    // The state is committed: a failing audit append (a full disk) must not keep a notice from going out, or the next sample and a restart would see the
    // committed hold and never send it. Every effect and every follow-up step runs, and the first failure is raised at the end, as before.
    let failure: unknown;
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { failure ??= error; bb.log.warn(`Slots transition step failed: ${String(error)}`); } };
    for (const effect of change.effects) {
      if (effect.type === "notify" && effect.observer) noticeRoutes.set(effect, { settings: routed, signature });
      if (effect.type === "audit") {
        await attempt(async () => {
          await store.audit(effect.event);
          if (effect.event.type === "place" || effect.event.type === "place-end") persisted.add(placeKey(effect.event));
        });
      }
      else {
        if (effect.watch) {
          if (verified.has(effect.watch.holderThreadId ? `${effect.watch.subject.key}\0${effect.watch.holderThreadId}` : effect.watch.subject.key) && settings.watchPolicy !== "off") pending.push(effect);
        } else await sendNotification(effect);
      }
    }
    await attempt(flushPlaces);
    await attempt(() => markEndedInputs(runtime.now()));
    kickInputs();
    kickReclaims();
    await attempt(() => orphans.sync());
    if (changed) bb.realtime.publish(SLOTS_CHANGED, { at: runtime.now() });
    if (failure !== undefined) throw failure;
    return change.result;
  }
  /** Input copies carried to other machines (`slots-run --input`): recorded before the first remote write, removed once the machine confirms the copy is gone. */
  let inputRecords: InputRecord[] = [];
  const inputInFlight = new Set<string>();
  const saveInputs = () => store.saveInputs(inputRecords);
  const useLive = (useId: string) => state.leases.some(l => l.uses?.some(u => u.id === useId)) || state.requests.some(r => r.uses?.some(u => u.id === useId));
  const inputEvent = (r: Pick<InputRecord, "hostId" | "threadId" | "useId" | "projectId">, outcome: string, extra: { reason?: string; files?: number; bytes?: number } = {}) =>
    transition({ type: "inputEvent", hostId: r.hostId, event: { threadId: r.threadId, useId: r.useId, ...(r.projectId ? { projectId: r.projectId } : {}), outcome, ...extra } });
  /** Under the queue after every change: a record whose use is gone (done, expired, released, revoked, its thread ended) becomes due now. */
  async function markEndedInputs(now: number) {
    let changed = false;
    for (const r of inputRecords) if (r.status === "staged" && !useLive(r.useId)) { r.status = "cleanup"; r.nextAt = now; changed = true; }
    if (changed) await saveInputs();
  }
  /** Starts, outside the queue, the cleanups that are due; a machine's reconcile also retries its spent records, at most five. */
  function kickInputs(reconcileHost?: string) {
    const now = runtime.now();
    const batch = inputRecords.filter(r => r.status === "cleanup" && (r.nextAt ?? 0) <= now);
    // Oldest attempt first, and every attempt moves a record to the back: records that keep failing cannot starve the others.
    if (reconcileHost) batch.push(...inputRecords.filter(r => r.hostId === reconcileHost && r.status === "pending" && !inputInFlight.has(r.useId)).sort((a, b) => (a.lastAt ?? a.at) - (b.lastAt ?? b.at)).slice(0, 5));
    const due = batch.filter(r => !inputInFlight.has(r.useId));
    for (const r of due) inputInFlight.add(r.useId);
    if (due.length) void runInputCleanups(due.map(r => r.useId)).catch(error => bb.log.warn(`Slots input cleanup: ${String(error)}`));
  }
  async function runInputCleanups(useIds: string[]) {
    await Promise.all(useIds.map(async useId => {
      const hostId = inputRecords.find(r => r.useId === useId)?.hostId;
      try {
        let result: InputCleanupResult | InputPendingCode = "unreachable";
        if (hostId) {
          const controller = new AbortController();
          try { result = (await deadline(inputCleanupCall(hostId, { useId }, controller.signal), 20_000)).result; }
          catch (error) { const code = classifyProbeError(error, controller.signal); result = code === "invalid-sample" ? "error" : code === "timeout" || code === "unsupported-entry" ? code : "unreachable"; }
          finally { controller.abort(); }
          await serial(() => settleInput(useId, result));
        }
      } catch (error) { if (!disposed) bb.log.warn(`Slots input cleanup ${useId}: ${String(error)}`); }
      finally { inputInFlight.delete(useId); }
    }));
  }
  /** A confirmed removal drops the record; any other answer counts a failed attempt: retries after 1, 5 and 15 minutes, then it stays `pending`, visible in status and the audit. */
  async function settleInput(useId: string, result: InputCleanupResult | InputPendingCode) {
    const r = inputRecords.find(x => x.useId === useId);
    if (!r) return;
    if (result === "removed" || result === "absent") {
      inputRecords = inputRecords.filter(x => x !== r); await saveInputs();
      await inputEvent(r, "cleaned", { reason: result });
      return;
    }
    const code = result as InputPendingCode, wasPending = r.status === "pending", sameCode = r.code === code;
    r.attempts++; r.code = code; r.lastAt = runtime.now();
    if (r.attempts <= INPUT_CLEANUP_RETRY_MS.length) { r.status = "cleanup"; r.nextAt = runtime.now() + INPUT_CLEANUP_RETRY_MS[r.attempts - 1]; }
    else { r.status = "pending"; delete r.nextAt; }
    await saveInputs();
    if (r.status === "cleanup") await inputEvent(r, "cleanup-retry", { reason: code });
    else if (!wasPending || !sameCode) await inputEvent(r, "cleanup-pending", { reason: code });
  }
  /** Free space on a machine whose disk hold is set, without any run: one reclaim per machine at a time and at most one per 10 minutes, awaited outside the queue. */
  const reclaimInFlight = new Set<string>(), reclaimLast = new Map<string, number>(), reclaimUnavailable = new Map<string, number>();
  const RECLAIM_INTERVAL_MS = 600_000, RECLAIM_DEADLINE_MS = 70_000;
  function kickReclaims() {
    const now = runtime.now();
    for (const [hostId, h] of Object.entries(state.hosts)) {
      if (!h.diskHold) { reclaimUnavailable.delete(hostId); continue; }
      // Only this Mac and the machines Slots is configured for: a machine removed from remoteHosts keeps its stored hold, but nothing of it is deleted any more.
      if (hostId !== localHostId && !Object.hasOwn(settings.hosts, hostId)) continue;
      const minFreeBytes = diskMinBytes(settingsFor(settings, hostId));
      if (minFreeBytes <= 0) continue;
      startReclaim(hostId, minFreeBytes, h.diskHold.since);
    }
  }
  /** At most one reclaim per machine at a time and one per 10 minutes; the call is awaited outside the queue. */
  function startReclaim(hostId: string, minFreeBytes: number, holdSince: number) {
    const now = runtime.now();
    if (disposed || reclaimInFlight.has(hostId) || now - (reclaimLast.get(hostId) ?? -Infinity) < RECLAIM_INTERVAL_MS) return;
    reclaimInFlight.add(hostId); reclaimLast.set(hostId, now);
    void runReclaim(hostId, minFreeBytes, holdSince).catch(error => { if (!disposed) bb.log.warn(`Slots disk reclaim ${hostId}: ${String(error)}`); }).finally(() => reclaimInFlight.delete(hostId));
  }
  /**
   * A fresh low reading starts the reclaim itself, before anything is written: when the volume that holds the state and audit files is the one that is full,
   * those writes fail with ENOSPC, the hold would never be stored and the machine would stay stuck. A reading below the minimum is all it needs.
   */
  function reclaimFromReading(hostId: string, bytes: number | null | undefined) {
    if (bytes === null || bytes === undefined || !initialized) return;
    const minFreeBytes = diskMinBytes(settingsFor(settings, hostId));
    if (minFreeBytes > 0 && bytes < minFreeBytes) startReclaim(hostId, minFreeBytes, 0);
  }
  async function runReclaim(hostId: string, minFreeBytes: number, holdSince: number) {
    const controller = new AbortController();
    let outcome: { result: DiskReclaimResult | "unavailable"; removed: number; freedBytes: number; freeBefore?: number; freeAfter?: number } = { result: "failed", removed: 0, freedBytes: 0 };
    try {
      const answer = await deadline(reclaimCall(hostId, { minFreeBytes }, controller.signal), RECLAIM_DEADLINE_MS);
      const int = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
      if ((DISK_RECLAIM_RESULTS as readonly string[]).includes(answer?.result) && int(answer.removed) !== undefined && int(answer.freedBytes) !== undefined) outcome = { result: answer.result, removed: answer.removed, freedBytes: answer.freedBytes, freeBefore: int(answer.freeBefore), freeAfter: int(answer.freeAfter) };
    } catch (error) { if (classifyProbeError(error, controller.signal) === "unsupported-entry") outcome = { result: "unavailable", removed: 0, freedBytes: 0 }; }
    finally { controller.abort(); }
    await serial(async () => {
      // An older entry is recorded once per hold; the 10-minute retries stay silent.
      if (outcome.result === "unavailable") { if (reclaimUnavailable.get(hostId) === holdSince) return; reclaimUnavailable.set(hostId, holdSince); }
      await transition({ type: "diskReclaim", hostId, ...outcome });
    });
  }
  /** Place events leave the saved outbox only after the audit file holds them; a replayed copy is read once (placeKey). */
  async function flushPlaces() {
    const outbox = state.placeOutbox ?? [];
    if (!outbox.length) return;
    const remoteHosts = new Set<string>();
    for (const event of outbox) {
      if (!persisted.has(placeKey(event))) { await store.audit(event); persisted.add(placeKey(event)); }
      if (event.type === "place") remember(event);
      if (event.type === "place" && event.hostId && event.hostId !== localHostId) remoteHosts.add(event.hostId);
    }
    state = { ...state, placeOutbox: [] };
    persisted.clear();
    dropOldPlaces(runtime.now());
    const serialized = JSON.stringify(state);
    await store.save(serialized);
    // A run granted on another machine checks that machine's spent cleanups before its command starts.
    for (const hostId of remoteHosts) kickInputs(hostId);
  }
  async function lookup(threadId: string) {
    try { return await deadline(bb.sdk.threads.get({ threadId })); }
    catch (error) {
      const e = error as { status?: number; statusCode?: number; code?: string };
      if (e.status === 404 || e.statusCode === 404 || e.code === "not_found" || e.code === "not-found") return null;
      throw error;
    }
  }
  let orphanClient: ReturnType<typeof bb.hosts.experimental_client<typeof slotsHostContract>> | undefined;
  const hostClient = () => (orphanClient ??= bb.hosts.experimental_client({ contract: slotsHostContract }));
  const orphanHost: HostApi = runtime.orphanHost ?? {
    snapshot: (hostId, input, signal) => hostClient().call("procSnapshot", input, { hostId, timeoutMs: 8000, signal }),
  };
  const orphans = createOrphanManager({
    accounting: hostId => ({ rev: acctRev.get(hostId) ?? 0, leases: accountingInventory(state, hostId) }),
    dir: store.dir, probeLock: runtime.orphanProbeLock, now: runtime.now, monotonic: runtime.monotonic, sleep: runtime.orphanSleep ?? (ms => sleep(ms)),
    mode: () => (native.orphanMode ?? "report") as OrphanMode,
    state: () => state, lookup, host: orphanHost,
    audit: event => store.audit(event), publish: () => bb.realtime.publish(SLOTS_CHANGED, { at: runtime.now() }),
    warn: message => bb.log.warn(message),
    notify: async (threadId, text) => { try { await sendOrAppend(bb, { threadId, text, guard: deadline }); } catch (error) { bb.log.warn(`Slots orphan notify ${threadId} failed: ${String(error)}`); } },
    cwdRoots: async (threadId, hostId) => {
      if (hostId !== localHostId) return {};
      const storage = await realpath(join(dataDir, "thread-storage", threadId)).catch(() => undefined);
      const thread = await lookup(threadId).catch(() => null);
      const environmentId = (thread as { environmentId?: string | null } | null)?.environmentId;
      const envPath = environmentId ? await deadline(bb.sdk.environments.get({ environmentId })).then(e => (e as { path?: string | null }).path ?? undefined, () => undefined) : undefined;
      // lsof reports real paths, so both roots are compared as real paths.
      const env = envPath ? await realpath(envPath).catch(() => undefined) : undefined;
      return { storage, env };
    },
  });
  async function checkThread(threadId: string) {
    const thread = await lookup(threadId);
    if (!thread || thread.deletedAt || thread.archivedAt) {
      await clearRecipients(new Set([threadId]));
      await transition({ type: "threadEnded", threadId, reason: thread?.archivedAt ? "archived" : "deleted" });
      return null;
    }
    return thread;
  }
  async function initialize() {
    if (initialized) return;
    const config = await deadline(bb.sdk.system.config());
    if (!config.primaryHostId) throw new Error("Cannot resolve BB server host");
    localHostId = config.primaryHostId;
    hostsReady = refreshHosts();
    dataDir = config.dataDir;
    const saved = await store.load();
    state = saved === undefined ? initialState() : stateSchema.parse(saved);
    // The cleaner is handed these ids and hosts: only records of the expected shape are trusted, once each.
    const savedInputs = await store.loadInputs(), seenInputs = new Set<string>();
    inputRecords = savedInputs.flatMap(raw => { const parsed = inputRecordSchema.safeParse(raw); if (!parsed.success || seenInputs.has(parsed.data.useId)) return []; seenInputs.add(parsed.data.useId); return [parsed.data as InputRecord]; });
    if (inputRecords.length !== savedInputs.length) bb.log.warn(`Slots: ignored ${savedInputs.length - inputRecords.length} unreadable input record(s)`);
    const outbox = new Set((state.placeOutbox ?? []).map(placeKey));
    const journal = await store.read(runtime.now(), ["place", "place-end", "observer-delivery"]);
    for (const event of journal) {
      if (event.type === "observer-delivery") continue;
      if (outbox.has(placeKey(event))) persisted.add(placeKey(event));
      if (event.type === "place" && event.at >= runtime.now() - DAY) remember(event);
    }
    await orphans.load();
    deliveries = journal.filter(event => event.type === "observer-delivery").slice(-50).reverse();
    // Phase 1 only reads: no core transition runs and no notice leaves before every recipient is known to be alive.
    // Owners before holders, whatever the recipients are: a dead holder must never return a lease to a dead owner.
    const ids = new Set([...state.requests.map(r => r.threadId), ...state.leases.map(l => l.ownerThreadId), ...state.leases.map(l => l.holderThreadId), ...(settings.observerThreadId ? [settings.observerThreadId] : []), ...Object.values(settings.observerEventThreads ?? {})]);
    const ended = new Map<string, "archived" | "deleted">();
    for (const id of ids) {
      const thread = await lookup(id);
      if (!thread || thread.deletedAt || thread.archivedAt) ended.set(id, thread?.archivedAt ? "archived" : "deleted");
    }
    // Phase 2: clear every invalid route in one write, then restore with the cleaned map, then end the dead participants.
    await clearRecipients(new Set(ended.keys()));
    await transition({ type: "restored" }); // also writes any place event a crash left in the outbox
    await clearDiskHolds(); // a hold stored while the check was on, with the check now off
    for (const [threadId, reason] of ended) await transition({ type: "threadEnded", threadId, reason });
    initialized = true;
    markReady();
  }
  async function sample(manual = false, away?: Record<string, number>, defer = false) {
    let readings: Awaited<ReturnType<typeof runtime.metrics>>;
    try { readings = await runtime.metrics(); }
    catch (error) {
      bb.log.warn(`Slots metrics failed: ${String(error)}`);
      // Free disk space does not depend on the memory probe: it is read on its own, so a failing memory reading cannot hide a full disk.
      readings = { memFreePct: 0, load1: settings.loadMax, diskFreeBytes: await (runtime.diskFree ?? diskFreeBytes)().catch(() => null) };
    }
    reclaimFromReading(localHostId, readings.diskFreeBytes);
    return transition({ type: "gateSample", hostId: localHostId, ...readings, ...(defer ? { defer: true } : {}), at: runtime.now() }, manual, undefined, undefined, away);
  }
  let presenceClient: ReturnType<typeof bb.hosts.experimental_client<typeof presenceHostContract>> | undefined;
  const probe = runtime.presence ?? (hostId => (presenceClient ??= bb.hosts.experimental_client({ contract: presenceHostContract })).call("presence", {}, { hostId, timeoutMs: 5000 }));
  /** Probes every machine in parallel (5 s each); one promise per machine with its raw readings, null when its probe failed. */
  function probePresence() {
    const hostIds = [localHostId, ...Object.keys(settings.hosts)];
    const awayMinutes = readValues().awayMinutes;
    return hostIds.map(async hostId => {
      const at = runtime.monotonic();
      const raw = await deadline(probe(hostId), 5000).catch(error => { bb.log.warn(`Slots presence ${hostId} failed: ${String(error)}`); return null; });
      presence.set(hostId, { ...decidePresence(raw, awayMinutes), at, ...(raw ? { cores: raw.cores } : {}) });
      if (hostId === localHostId || Object.hasOwn(settings.hosts, hostId)) reclaimFromReading(hostId, raw?.diskFreeBytes);
      // `readAt` stamps this probe's disk reading wherever it is applied, so it counts once.
      return { hostId, raw, at, readAt: runtime.now() };
    });
  }
  const invalid = (message: string): Result<never> => ({ ok: false, error: { code: "invalid-input", message } });
  const cpuStore = runtime.cpuStore ?? new CpuStore(store.dir);
  const cpuSamplingOn = () => (native.cpuSampling ?? "on") !== "off";
  /** The retained CPU series: read outside the queue (it never touches Slots state), after the first initialization has told which machine is this one. */
  async function cpuView(raw: unknown): Promise<Result<unknown>> {
    const parsed = inputs.cpu.safeParse(raw);
    if (!parsed.success) return invalid(parsed.error.message);
    const p = parsed.data;
    try {
      await serial(async () => { await initialize(); settings = await getSettings(); });
      const now = runtime.now(), since = p.since ?? now - 3_600_000, until = p.until ?? now;
      if (p.hostId !== undefined && !CPU_HOST_ID.test(p.hostId)) return invalid("hostId is a bb machine id: letters, digits, '_' and '-'");
      const ids = p.hostId !== undefined ? [p.hostId] : [...new Set([localHostId, ...Object.keys(settings.hosts), ...await cpuStore.hosts()])];
      const hosts = await Promise.all(ids.map(async hostId => ({ hostId, local: hostId === localHostId, ...await cpuStore.read(hostId, { since, until, now, ...(p.limit !== undefined ? { limit: p.limit } : {}), ...(p.cursor !== undefined ? { after: p.cursor } : {}) }) })));
      return { ok: true, data: { since, until, sampling: cpuSamplingOn() ? "on" : "off", hosts } };
    } catch (error) { return invalid(String(error)); }
  }
  /** Read outside the queue and before initialization: it needs no state, so it answers on a cold start and changes nothing. */
  async function explainView(raw: unknown): Promise<Result<unknown>> {
    const parsed = inputs.explain.safeParse(raw);
    if (!parsed.success || !USE_ID.test(parsed.data.useId)) return invalid("Pass one use ID, `use-` and digits, e.g. `bb slots explain use-123`");
    const { useId } = parsed.data, now = runtime.now();
    let journal: Awaited<ReturnType<DiskStore["trace"]>>;
    try { journal = await store.trace(now); }
    catch (error) {
      bb.log.warn(`Slots explain could not read the journal: ${String(error)}`);
      return { ok: false, error: { code: "read-failed", message: "The Slots journal could not be read; see `bb plugin logs slots`" } };
    }
    const report = explainUse(journal.events, useId, { now, from: journal.from });
    if (!report.attempts.length) return { ok: false, error: { code: "not-found", message: `No place record of ${useId} ${journal.from === undefined ? "in an empty journal" : `from ${new Date(journal.from).toISOString()} to ${new Date(now).toISOString()}`}; the journal keeps 14 days` } };
    return { ok: true, data: report };
  }
  /** `hosts`: the machines a thread may be on; default the saved ones, a write passes the list it is about to save. */
  async function localThread(threadId: string, hosts: readonly string[] = Object.keys(settings.hosts)) {
    const thread = await checkThread(threadId);
    if (!thread) throw new Error("Thread is missing, archived or deleted");
    const hostId = (thread.environmentId ? (await deadline(bb.sdk.environments.get({ environmentId: thread.environmentId }))).hostId : null);
    if (hostId !== localHostId && !(hostId && hosts.includes(hostId))) throw new Error(`Slots leases only on the BB server host (${localHostId}) and machines listed in the remoteHosts setting; thread ${threadId} is on ${hostId ?? "an unknown host"}`);
    return Object.assign(thread, { slotsHostId: hostId as string });
  }
  async function changeObserver(threadId: string | null, events: string, previousEnded = false) {
    const previousThreadId = settings.observerThreadId;
    const previousEvents = settings.observerEvents;
    const nextEvents = parseObserverEvents(events);
    const target = threadId ? await localThread(threadId) : null;
    if (previousThreadId === threadId && previousEvents.join(",") === nextEvents.join(",")) return;
    await persistConfig({ ...(previousThreadId !== threadId ? { observerThreadId: threadId ?? "" } : {}),
      ...(previousEvents.join(",") !== nextEvents.join(",") ? { observerEvents: nextEvents.join(",") } : {}) });
    settings = await getSettings();
    if ((await effectiveObserver()).source === "fallback") await transition({ type: "observer", hostId: localHostId, previousThreadId, previousEvents, previousEnded, title: target?.title ?? threadId });
  }
  /** Drops every recipient that is gone (the general observer and any kind's route) in one config write; one audit record names the kinds that lost theirs. */
  async function clearRecipients(gone: ReadonlySet<string>) {
    const previousThreadId = settings.observerThreadId, previousEvents = settings.observerEvents;
    const generalGone = previousThreadId !== null && gone.has(previousThreadId);
    const routes = settings.observerEventThreads ?? {};
    const changes = OBSERVER_EVENTS.flatMap(event => routes[event] && gone.has(routes[event]!) ? [{ event, from: routes[event]!, to: null }] : []);
    if (!generalGone && !changes.length) return;
    const kept = Object.fromEntries(Object.entries(routes).filter(([event]) => !changes.some(c => c.event === event))) as Partial<Record<ObserverEvent, string>>;
    const none = changes.length > 0 && Object.keys(kept).length === 0;
    await persistConfig({ ...(generalGone ? { observerThreadId: "" } : {}), ...(changes.length && !none ? { observerEventThreads: formatObserverEventThreads(kept) } : {}) }, none ? ["observerEventThreads"] : []);
    settings = await getSettings();
    if (generalGone && (await effectiveObserver()).source === "fallback") await transition({ type: "observer", hostId: localHostId, previousThreadId, previousEvents, previousEnded: true, title: null });
    if (changes.length) await transition({ type: "observerRoutes", hostId: localHostId, cause: "ended", changes });
  }
  /** Changes one kind's recipient (`null` clears it) and nothing else: reads the current map under the queue, so two clients with an old view edit different kinds independently. */
  async function setEventThread(event: ObserverEvent, threadId: string | null) {
    if (threadId) await localThread(threadId);
    const routes = settings.observerEventThreads ?? {};
    const from = routes[event] ?? null;
    if (from === threadId) return;
    const next = { ...routes };
    if (threadId) next[event] = threadId; else delete next[event];
    await persistConfig(Object.keys(next).length ? { observerEventThreads: formatObserverEventThreads(next) } : {}, Object.keys(next).length ? [] : ["observerEventThreads"]);
    settings = await getSettings();
    await transition({ type: "observerRoutes", hostId: localHostId, cause: "set", changes: [{ event, from, to: threadId }] });
  }
  let hostName: { until: number; value: string | null } | undefined;
  const hostNames = () => Object.fromEntries([...hostInfo].map(([id, info]) => [id, info.name]));
  async function refreshHosts() {
    try { knownHosts = (await deadline(bb.sdk.hosts.list())).filter(h => h.id !== localHostId).map(h => ({ id: h.id, name: h.name, connected: h.status === "connected" })); }
    catch { knownHosts = []; }
    for (const host of knownHosts) hostInfo.set(host.id, { connected: host.connected, name: host.name });
  }
  const lastWrapperRefusal = new Map<string, number>();
  async function refreshRequest(method: "orphansRefresh" | "windowCheck", raw: unknown, signal?: AbortSignal, caller?: string): Promise<Result<unknown>> {
    const entered = runtime.monotonic();
    const parsed = method === "windowCheck" ? inputs.windowCheck.safeParse(raw) : inputs.orphansRefresh.safeParse(raw);
    if (!parsed.success) return invalid(parsed.error.message);
    const refuse = (code: string, detail?: string): Result<WindowResult> => ({ ok: true, data: { clean: false, hostId: parsed.data.hostId ?? "", at: 0, ageMs: null, blockers: [], unchecked: [], notes: [], refusal: { code, ...(detail ? { detail } : {}) } } });
    if (signal?.aborted) return method === "windowCheck" ? refuse("canceled") : invalid("canceled");
    if (!initialized) {
      let timer: ReturnType<typeof setTimeout> | undefined, abort = () => {};
      const canceled = new Promise<boolean>(resolve => { abort = () => resolve(false); signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort(); });
      const ready = await Promise.race([readiness.then(() => true), canceled, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, 10_000 - (runtime.monotonic() - entered))); })]);
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return method === "windowCheck" ? refuse("canceled") : invalid("canceled");
      if (!ready || runtime.monotonic() >= entered + 10_000) {
        if (method === "windowCheck") return refuse("not-ready");
        const ids = parsed.data.hostId ? [parsed.data.hostId] : [...new Set([localHostId || "unknown", ...Object.keys(settings.hosts)])];
        const hosts = Object.fromEntries(ids.map(id => [id, { at: 0, ageMs: null, probeMs: 0, registered: 0, overflow: 0,
          counters: { checked: 0, clean: 0, unknown: 0, live: 0, waitLauncher: 0, wouldStop: 0, expired: 0, pending: 0 }, candidates: [], skipped: 0,
          lastRefresh: { at: runtime.now(), status: "failed" as const, unchecked: [], reason: "not-ready" } }]));
        return { ok: true, data: { mode: (native.orphanMode ?? "report") as OrphanMode, hosts } };
      }
    }
    const hosts = [localHostId, ...Object.keys(settings.hosts)];
    const ids = parsed.data.hostId ? [parsed.data.hostId] : hosts;
    if (ids.some(id => !hosts.includes(id))) return method === "windowCheck" ? refuse("unknown-host") : invalid("unknown-host");
    if ((native.orphanMode ?? "report") === "off") return method === "windowCheck" ? refuse("capability-missing") : invalid("capability-missing");
    const leaseId = method === "windowCheck" ? (parsed.data as { leaseId?: string }).leaseId : undefined;
    if (leaseId) {
      if (!caller) return refuse("lease-needs-caller");
      const code = await serial(async () => { const lease = state.leases.find(l => l.id === leaseId); const error = !lease || lease.holderThreadId !== caller ? "lease-not-yours" : lease.hostId !== ids[0] ? "lease-wrong-host" : lease.pool !== "heavy" ? "lease-not-heavy" : undefined; return error; });
      if (code) return refuse(code);
    }
    let results: Awaited<ReturnType<typeof orphans.refresh>>[];
    try { results = await Promise.all(ids.map(host => orphans.refresh(host, entered, callback => serial(async () => callback()), signal))); }
    catch (error) { return method === "windowCheck" ? refuse(signal?.aborted ? "canceled" : "probe-failed", signal?.aborted ? undefined : String(error)) : invalid(signal?.aborted ? "canceled" : String(error)); }
    if (signal?.aborted) return method === "windowCheck" ? refuse("canceled") : invalid("canceled");
    if (method === "windowCheck") return { ok: true, data: decideWindow({ hostId: ids[0]!, result: results[0]!, leaseId, caller }) };
    const report: OrphanReport = { mode: (native.orphanMode ?? "report") as OrphanMode, hosts: Object.fromEntries(ids.map((id, i) => [id, results[i]!.preparedReport!])) };
    return { ok: true, data: report };
  }
  /** `bb slots mirror recover`: one machine's list, plan or apply. It touches no Slots state, so it runs outside the queue; the machine must be this one or one of remoteHosts. */
  async function mirrorRecoverRequest(raw: unknown, signal?: AbortSignal): Promise<Result<unknown>> {
    const parsed = inputs.mirrorRecover.safeParse(raw);
    if (!parsed.success) return invalid(parsed.error.message);
    const { hostId, mode, key } = parsed.data;
    try { await serial(async () => { await initialize(); settings = await getSettings(); }); } catch (error) { return { ok: false, error: { code: "unreachable", message: String(error) } }; }
    if (![localHostId, ...Object.keys(settings.hosts)].includes(hostId)) return invalid("unknown-host");
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try { return { ok: true, data: await deadline(recoverCall(hostId, key === undefined ? { mode } : { mode, key }, controller.signal), recoverServerMs(mode)) }; }
    catch (error) {
      const e = (error ?? {}) as { code?: unknown };
      if (e.code === "unknown_method") return { ok: false, error: { code: "unknown_method", message: "that machine runs an older Slots without this command; update Slots there. Nothing was changed" } };
      if (error instanceof DeadlineError || classifyProbeError(error, controller.signal) === "timeout") return { ok: false, error: { code: "timeout", message: mode === "apply" ? RECOVER_TIMEOUT_TEXT : "timed out; nothing was changed; run again" } };
      // A dispatched apply whose answer was lost may have run to the end: only the dry run can tell.
      if (mode === "apply") return { ok: false, error: { code: "unreachable", message: "outcome unconfirmed: the answer of that machine was lost, so markers may be partly or fully removed (each only after a verified backup); run the dry run (plan) and then the command again" } };
      return { ok: false, error: { code: "unreachable", message: "could not reach that machine; nothing was changed" } };
    } finally { controller.abort(); signal?.removeEventListener("abort", stop); }
  }
  /** A machine's presence reading while it is still fresh: what both status views count extra away slots from. */
  const freshPresence = (hostId: string) => {
    const reading = presence.get(hostId);
    return reading && runtime.monotonic() - reading.at <= REMOTE_READING_MS ? reading : undefined;
  };
  /**
   * `status --mine`: read only from dispatch to response, outside the queue. No initialization, settings read, transition, probe or SDK call:
   * it waits for the startup the background services run and reads the state and settings in memory.
   */
  async function mineRequest(raw: unknown, caller?: string): Promise<Result<unknown>> {
    const parsed = inputs.status.safeParse(raw);
    if (!parsed.success) return invalid(parsed.error.message);
    const forbidden = (message: string): Result<never> => ({ ok: false, error: { code: "forbidden", message } });
    if (!caller) return forbidden("status --mine needs a BB thread context: run `bb slots status --mine` inside a thread or call slots_status with mine");
    if (parsed.data.threadId !== undefined && parsed.data.threadId !== caller) return forbidden(`status --mine shows only your own thread (${caller}); omit threadId`);
    if (parsed.data.hostId !== undefined) return invalid("hostId does not apply with mine: the view covers all machines");
    if (!initialized) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ready = await Promise.race([readiness.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 10_000); })]);
      clearTimeout(timer);
      if (!ready) return { ok: false, error: { code: "unreachable", message: "Slots is still starting" } };
    }
    const now = runtime.now();
    // A startup that no call has followed yet leaves the settings read before this machine's id was known.
    return { ok: true, data: mineStatus(state, { now, settings: { ...settings, primaryHostId: localHostId }, hostNames: hostNames() }, caller, {
      away: hostId => freshPresence(hostId)?.away === true,
      mirrorWaitSince: useId => { const wait = mirrorWaits.get(useId); return wait && wait.until > now ? wait.since : undefined; },
      names: { [localHostId]: hostName?.value ?? "this Mac" },
    }) };
  }
  /** A waiting CLI call's poll: queued like \`status\`, so it sees every change before it, without the orphan report, day summary or titles. */
  const waitView = (raw: unknown) => serial<Result<WaitStatus>>(async () => {
    await initialize(); settings = await getSettings();
    const { requestId, hostId } = raw as { requestId?: string; hostId?: string };
    const host = hostId === localHostId ? settings : hostId !== undefined && Object.hasOwn(settings.hosts, hostId) ? settings.hosts[hostId] : undefined;
    return { ok: true, data: { ...(requestId === undefined ? {} : waitStatus(state, requestId, settings)), ...(host ? { heartbeatIntervalMs: host.heartbeatIntervalMs } : {}) } };
  });
  const invoke: Invoke = async (method, raw, defaultHost = false, client, signal, caller) => {
    if (method === "waitStatus") return waitView(raw);
    if (method === "status" && (raw as { mine?: unknown } | null | undefined)?.mine === true) return mineRequest(raw, caller);
    if (method === "cpu") return cpuView(raw);
    if (method === "explain") return explainView(raw);
    if (method === "orphansRefresh" || method === "windowCheck") return refreshRequest(method, raw, signal, caller);
    if (method === "mirrorRecover") return mirrorRecoverRequest(raw, signal);
    const result = await serial<Result<unknown>>(async () => {
    if (caller && ADMIN_TOOLS.has(method) && (await effectiveObserver()).threadId !== caller) return { ok: false, error: { code: "forbidden", message: "Only the current observer may use this tool" } };
    await initialize(); settings = await getSettings();
    const parsed = inputs[method].safeParse(defaultHost ? { ...(raw as object), hostId: (raw as Record<string, unknown>).hostId || localHostId } : raw);
    if (!parsed.success) return invalid(parsed.error.message);
    // Every surface uses the same validated dispatcher; caller host comes from the thread.
    const p = parsed.data as Record<string, any>;
    try {
      const thread = p.threadId ? await localThread(p.threadId) : null;
      const threadHost = thread?.slotsHostId ?? null;
      if (method === "acquire" && client) {
        const refusal = wrapperRefusal(client, p.pool === "heavy");
        if (refusal) {
          const now = runtime.now();
          for (const [id, at] of lastWrapperRefusal) {
            if (now - at >= 60_000) lastWrapperRefusal.delete(id);
          }
          if (thread && threadHost && !lastWrapperRefusal.has(thread.id) && lastWrapperRefusal.size < 1000) {
            await transition({ type: "wrapperRefused", hostId: threadHost, threadId: thread.id, reason: refusal.detail });
            lastWrapperRefusal.set(thread.id, now);
          }
          return invalid(`${refusal.detail}. ${refusal.fix}`);
        }
      }
      if (method === "clockBegin") p.token = Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(36)]).join("");
      if (method === "acquire" && p.targetHostId !== undefined) {
        if (p.pool !== "heavy" || [p.place, p.spill, p.localReason, p.why, p.retryOf].some(value => value !== undefined))
          return invalid("targetHostId is for a heavy acquire without placement or wrapper fields");
        if (p.targetHostId !== localHostId && !Object.hasOwn(settings.hosts, p.targetHostId))
          return invalid("targetHostId must be the BB server host or a host configured in Slots");
      }
      let acceptedLocalReason: string | undefined;
      let localReasonStatus: "absent" | "accepted" | "rejected" | undefined;
      if (method === "acquire" && p.pool === "heavy" && p.place === "local") {
        if (p.why === "flag" && p.localReason === undefined) {
          return invalid("Refresh your saved slots-run wrapper with bb slots wrapper before using --local.");
        }
        // Wrapper safety fallbacks keep the run here even if a separate override is refused.
        const forcedLocal = p.why !== undefined && p.why !== "flag";
        if (p.localReason !== undefined) {
          if (LOCAL_OVERRIDE_REASONS.includes(p.localReason)) {
            acceptedLocalReason = p.localReason;
            localReasonStatus = "accepted";
            p.why ??= "flag";
            p.spill = false;
            delete p.clockCheck;
          } else {
            localReasonStatus = p.localReason === "" ? "absent" : "rejected";
            p.placementWarning = `Ignored --local: --local-reason (RPC localReason) must be one of ${LOCAL_OVERRIDE_REASONS.join(", ")}.`;
            if (forcedLocal) p.placementWarning += ` The wrapper still requires a local lease (${p.why}).`;
            if (!forcedLocal) {
              p.place = "project";
              delete p.why;
            }
          }
        }
      }
      if (method === "acquire") {
        p.localReason = acceptedLocalReason;
        // The CLI context stays separate from the strict public acquire schema.
        p.localReasonStatus = localReasonStatus;
        if (p.pool === "heavy" && client?.wrapperVersion && !client.direct) {
          if (p.why === "not-git") {
            p.gitRootLookup = "failed";
            p.trigger = "cwd";
            p.pathClass = client.pathClass;
          } else if (p.why === "outside-path" && client.trigger !== "cwd") {
            p.trigger = client.trigger;
            p.pathClass = client.pathClass;
          }
        }
        const name = client?.commandName;
        if (p.pool === "heavy" && name && name.length <= 64 && /^[A-Za-z0-9_]/.test(name) && !/[^A-Za-z0-9_.-]/.test(name)) {
          p.commandName = name;
        }
      }
      // The project is fixed here, when the run is accepted, and travels with the request, use and place event.
      if ((method === "request" || method === "acquire") && thread?.projectId) p.projectId = thread.projectId;
      if (method === "acquire" && p.place === "project") { p.place = thread?.projectId ? (projectSettings[thread.projectId] ?? "auto") : "auto"; if (p.place === "local") p.why ??= "project"; }
      // The port is probed and reserved on this Mac, so a server elsewhere cannot use it.
      if (threadHost && threadHost !== localHostId && (method === "request" || method === "acquire") && p.pool === "service") return invalid(`A service lease is for a server on this Mac (${localHostId}), where its port is reserved; thread ${p.threadId} is on ${threadHost}`);
      if (threadHost && (method === "request" || method === "acquire" || method === "gate" || method === "port")) {
        // Heavy work runs on the caller's own machine (spill picks another one in the engine); local-model devices and the machine check live on the server host.
        const own = (method === "request" || method === "acquire") && p.pool === "heavy" ? threadHost : localHostId;
        const asked = (raw as Record<string, unknown>).hostId;
        if (asked && asked !== own) return invalid(`hostId ${String(asked)} is not where this ${method} runs (${own}); omit hostId${method === "acquire" ? ", or pass spill to allow another machine" : ""}`);
        p.hostId = own;
      }
      // Only this server's own queue serves local-model leases: any other host id is a typed answer, not an error.
      if (method === "localModelReadiness") return p.hostId !== localHostId ? { ok: true, data: { state: "not_ready", reasonCode: "unknown_host" } } : localModelReadiness(state, { now: runtime.now(), settings }, p.hostId, p.device);
      if (p.hostId && p.hostId !== localHostId && !Object.hasOwn(settings.hosts, p.hostId)) return invalid(`Slots leases only on the BB server host (${localHostId}) and machines listed in the remoteHosts setting`);
      // The startup host list is bounded by deadline(); the first settings read waits for it.
      if (method === "settingsRead" || method === "config") await hostsReady;
      if (method === "settingsRead") return { ok: true, data: formView() };
      if (method === "settingsWrite" || method === "config") {
        let patch: Partial<SettingValues> = p.values ?? {};
        let unset: SettingKey[] = p.unset ?? [];
        if (method === "config") {
          // With a key, config reads and returns only that setting to keep agent output small.
          if (p.operation === "show" || p.operation === "get") {
            if (p.key) return { ok: true, data: settingView(p.key) };
            // The wrapper binds a thread-storage export folder to this path: only for a thread on this host, and only when the data folder is known.
            const storage = p.callerThreadId && dataDir ? await localThread(p.callerThreadId).then(t => t.slotsHostId === localHostId ? join(dataDir, "thread-storage", t.id) : undefined, () => undefined) : undefined;
            return { ok: true, data: { ...formView(), ...(storage ? { threadStorage: storage } : {}) } };
          }
          if (!p.key || (p.operation === "set" && p.value === undefined)) throw new Error("Config needs a key: `bb slots config get loadMax`, `bb slots config set loadMax 12` or `bb slots config unset loadMax`");
          if (p.operation === "unset") unset = [p.key];
          else patch = { [p.key]: typeof defaults[p.key as SettingKey] === "number" && typeof p.value === "string" ? Number(p.value) : p.value };
        }
        const candidate = { ...readValues(), ...patch, ...Object.fromEntries(unset.map(key => [key, defaults[key]])) } as ReturnType<typeof readValues>;
        // A recipient is checked against the machines this same write leaves configured, not the ones it replaces.
        const candidateHosts = parseRemoteHosts(candidate.remoteHosts).map(([hostId]) => hostId).filter(hostId => hostId !== localHostId);
        if (("observerThreadId" in patch || unset.includes("observerThreadId")) && candidate.observerThreadId.trim()) await localThread(candidate.observerThreadId.trim(), candidateHosts);
        if ("observerEventThreads" in patch) {
          // One check for every writer: each recipient of the written map must be a live thread on a Slots host; the map is stored in its canonical form.
          const routes = parseObserverEventThreads(String(candidate.observerEventThreads));
          for (const id of new Set(Object.values(routes))) await localThread(id, candidateHosts);
          patch = { ...patch, observerEventThreads: formatObserverEventThreads(routes) };
        }
        const previousThreadId = settings.observerThreadId, previousEvents = settings.observerEvents, previousRoutes = settings.observerEventThreads ?? {};
        await persistConfig(patch, unset);
        const routeChanges = OBSERVER_EVENTS.flatMap(event => (previousRoutes[event] ?? null) === (settings.observerEventThreads?.[event] ?? null) ? [] : [{ event, from: previousRoutes[event] ?? null, to: settings.observerEventThreads?.[event] ?? null }]);
        if (routeChanges.length) await transition({ type: "observerRoutes", hostId: localHostId, cause: "set", changes: routeChanges });
        if ((previousThreadId !== settings.observerThreadId || previousEvents.join(",") !== settings.observerEvents.join(",")) && (await effectiveObserver()).source === "fallback") {
          const target = settings.observerThreadId ? await lookup(settings.observerThreadId) : null;
          await transition({ type: "observer", hostId: localHostId, previousThreadId, previousEvents, title: target?.title ?? settings.observerThreadId });
        }
        return { ok: true, data: method === "config" ? settingView(p.key) : formView() };
      }
      if (method === "observer") {
        if (p.projectId) {
          const result = await projectManager(p.projectId);
          const id = result?.status === "assigned" ? result.manager.threadId : null;
          const thread = id ? await checkThread(id) : null;
          return { ok: true, data: { projectId: p.projectId, threadId: id, title: thread?.title ?? null, source: id ? "manager" : "fallback", tracker: result?.tracker ?? null, events: settings.observerEvents, eventThreads: { ...(settings.observerEventThreads ?? {}) } } };
        }
        const target = p.clear ? null : p.self ? p.threadId : p.toThreadId ?? settings.observerThreadId;
        if (p.event !== undefined) await setEventThread(p.event, p.eventThread && p.eventThread !== "none" ? p.eventThread : null);
        else if (p.clear || p.self || p.toThreadId || p.events !== undefined) await changeObserver(target, p.events ?? settings.observerEvents.join(","));
        const effective = await effectiveObserver();
        const thread = effective.threadId ? await checkThread(effective.threadId) : null;
        return { ok: true, data: { threadId: effective.threadId, title: thread?.title ?? null, ...(effective.projectId ? { projectId: effective.projectId, source: effective.source, tracker: effective.tracker } : {}), events: settings.observerEvents, eventThreads: { ...(settings.observerEventThreads ?? {}) } } };
      }
      if (method === "status") {
        // This Mac first, then the configured machines, then any other host that still holds work.
        const snapshot = statusSnapshot(state, { now: runtime.now(), settings, hostNames: hostNames() }, p.hostId ?? [...new Set([localHostId, ...Object.keys(settings.hosts), ...Object.keys(state.hosts)])]);
        snapshot.pools = snapshot.pools.filter(pool => pool.hostId === localHostId || Object.hasOwn(settings.hosts, pool.hostId) || pool.leases.length || pool.queue.length);
        const hostSettings: Record<string, HostSettings> = { [localHostId]: settings, ...settings.hosts };
        for (const pool of snapshot.pools) {
          const reading = freshPresence(pool.hostId);
          if (pool.pool !== "heavy" || !reading) continue;
          const extra = reading.away && !pool.mode ? Math.max(0, capacityFor(state, pool.hostId, "heavy", settings, undefined, runtime.now(), true) - pool.capacity) : 0;
          pool.presence = { away: reading.away, idleMinutes: reading.idleMinutes, ...(reading.media.length ? { media: reading.media } : {}), extra, reason: reading.reason };
        }
        const now = runtime.now();
        dropOldPlaces(now);
        const day = [...dayPlaces.values()];
        // A machine that left remoteHosts drops out at once, before the docker-health cycle clears its state.
        if (snapshot.disk) snapshot.disk = Object.fromEntries(Object.entries(snapshot.disk).filter(([id]) => id === localHostId || Object.hasOwn(settings.hosts, id)));
        if (snapshot.dockerHealth) snapshot.dockerHealth = Object.fromEntries(Object.entries(snapshot.dockerHealth).filter(([id]) => id === localHostId || Object.hasOwn(settings.hosts, id)));
        const dockerTargetList = dockerTargets(native);
        const dockerHosts = [localHostId, ...Object.keys(settings.hosts)].filter(id => typeof p.hostId !== "string" || id === p.hostId)
          .map(id => dockerHostView(id, id !== localHostId, dockerTargetList.find(target => target.hostId === id)?.requested ?? "off", state.hosts[id]?.dockerHealth, now));
        const spentInputs = inputRecords.filter(r => r.status !== "staged");
        for (const [useId, wait] of mirrorWaits) if (wait.until <= now) mirrorWaits.delete(useId);
        return { ok: true, data: { ...snapshot, ...(mirrorWaits.size ? { mirrorWaits: Object.fromEntries([...mirrorWaits].map(([useId, wait]) => [useId, wait.since])) } : {}), ...(spentInputs.length ? { inputStaging: structuredClone(spentInputs) } : {}), ...(deliveries.length ? { deliveries: structuredClone(deliveries) } : {}), dockerHosts, hostSettings, localHostId, deviceHosts: settings.deviceHosts, modelHoldMinutes: settings.modelHoldMinutes, settingsWarnings, watcher: watcher.diagnostics(), orphans: orphans.report([localHostId, ...Object.keys(settings.hosts)]), placementDay: placementSummary(day, now - DAY, now + 1, voidedRuns(day)) } };
      }
      if (method === "runBind") return { ok: true, data: await orphans.bind({ threadId: p.threadId, useId: p.useId, regId: p.regId, pid: p.pid, launcherPid: p.launcherPid, why: p.why }) };
      if (method === "runRegister") return { ok: true, data: await orphans.register(p.threadId, p.useId, p.hostId) };
      if (method === "orphans") return { ok: true, data: orphans.report([localHostId, ...Object.keys(settings.hosts)]) };
      // Device registration belongs to local-models; it is an RPC only, not an agent tool or CLI command.
      if (method === "devices") return p.devices ? transition({ type: "devices", hostId: localHostId, devices: p.devices }) : { ok: true, data: { devices: deviceList(state, localHostId) } };
      if (method === "placement") {
        if (p.projectId !== undefined && !(await bb.sdk.projects.list()).some(project => project.id === p.projectId)) return invalid(`Unknown project ${p.projectId}; pass a BB project ID`);
        // The short view returns before input transport is counted, so it asks for no input records.
        const now = runtime.now(), events = await store.read(now, p.summary ? ["place", "place-end"] : ["place", "place-end", "input"]);
        const since = p.since ?? now - DAY, until = p.until ?? now + 1;
        const { unknownProject, ...time } = placementTime(events, state.leases, since, until, now, p.projectId);
        const live = new Set(state.leases.flatMap(l => [l.id, ...(l.uses ?? []).map(u => u.id)]));
        const summary = placementSummary(events, since, until, voidedRuns(events), p.projectId, { ids: live, now });
        if (summary.project && unknownProject) Object.assign(summary.project.unknown, unknownProject);
        if (p.summary) return { ok: true, data: placementBrief(summary, time, localHostId) };
        const carried = inputTransportSummary(events, since, until, inputRecords, p.projectId, now);
        return { ok: true, data: { ...summary, time, ...(carried ? { inputTransport: carried } : {}) } };
      }
      if (method === "input") {
        const lease = state.leases.find(l => l.uses?.some(u => u.id === p.useId && u.threadId === p.threadId));
        if (!lease) return invalid("Use not found among your live leases; report an input only while its slots-run use is running");
        const record = inputRecords.find(r => r.useId === p.useId);
        const base = { hostId: lease.hostId, threadId: p.threadId as string, useId: p.useId as string, ...(thread?.projectId ? { projectId: thread.projectId } : {}) };
        if (p.event === "staged") {
          if (readValues().inputTransport !== "on") return invalid("Input transport is off (operator setting inputTransport); run without --input or ask the operator");
          if (lease.hostId === localHostId) return invalid("Inputs are carried only to another machine; this use runs on the BB server host");
          if (p.files === undefined || p.bytes === undefined) return invalid("event staged needs files and bytes");
          // Persisted before the answer: the wrapper writes nothing on the other machine until this returns.
          inputRecords = [...inputRecords.filter(r => r.useId !== p.useId), { useId: base.useId, leaseId: lease.id, hostId: lease.hostId, threadId: base.threadId, ...(base.projectId ? { projectId: base.projectId } : {}), files: p.files, bytes: p.bytes, at: runtime.now(), status: "staged", attempts: 0 }];
          await saveInputs();
          return transition({ type: "inputEvent", hostId: base.hostId, event: { threadId: base.threadId, useId: base.useId, ...(base.projectId ? { projectId: base.projectId } : {}), outcome: "staged", files: p.files, bytes: p.bytes, reason: (p.classes ?? []).join(",") } });
        }
        if (p.event !== "refused" && !record) return invalid(`event ${p.event} needs a staged input on this use`);
        return transition({ type: "inputEvent", hostId: base.hostId, event: { threadId: base.threadId, useId: base.useId, ...(base.projectId ? { projectId: base.projectId } : {}), outcome: p.event, ...(p.event === "refused" ? { reason: p.reason } : {}) } });
      }
      if (method === "log") return { ok: true, data: { events: (await store.logs(p.since ?? 0, p.limit ?? 100, runtime.now(), p.hostId)).map(visiblePlaceEvent) } };
      if (method === "gate" || method === "grant") await sample(method === "grant");
      if (method === "transfer") {
        const target = await localThread(p.toThreadId);
        if (target.slotsHostId !== threadHost) return invalid("Transfer only to a child on the same machine; a child elsewhere leases its own machine's capacity");
        return transition({ ...p, type: "transfer", isChild: target.parentThreadId === p.threadId } as Input);
      }
      if (method === "port") {
        if (!state.leases.some(l => l.holderThreadId === p.threadId && l.hostId === localHostId)) return invalid("Port requires a held lease on this Mac; for a long-lived server take one with `--pool service`");
        const existing = state.ports.find(port => port.hostId === localHostId && port.threadId === p.threadId);
        if (existing) return transition({ type: "portLease", hostId: localHostId, threadId: p.threadId, port: existing.port });
        for (const port of portCandidates(state, localHostId, settings)) {
          if (await runtime.probePort(port)) return transition({ type: "portLease", hostId: localHostId, threadId: p.threadId, port });
        }
        return invalid("No free ports in the configured range");
      }
      if (method === "setCapacity" && p.withModel) {
        if (p.pool !== "heavy") return invalid("With-model capacity applies only to heavy jobs");
        if (p.hostId === localHostId) {
          if (p.capacity > cores) return invalid(`Heavy capacity cannot exceed ${cores} CPU cores`);
          await persistConfig({ heavyCapacityWithModel: p.capacity });
        } else {
          const entries = new Map(parseRemoteHosts(readValues().remoteHostsWithModel));
          entries.set(p.hostId, p.capacity);
          await persistConfig({ remoteHostsWithModel: [...entries].map(([h, n]) => `${h}=${n}`).join(",") });
        }
        return { ok: true, data: { capacity: p.capacity } };
      }
      if (method === "setCapacity" && p.hostId !== localHostId) {
        if (p.pool !== "heavy") return invalid("Other machines have only the heavy pool");
        // Edit only this machine's entry of remoteHosts.
        await persistConfig({ remoteHosts: parseRemoteHosts(readValues().remoteHosts).map(([h, n]) => `${h}=${h === p.hostId ? p.capacity : n}`).join(",") });
        settings = await getSettings();
      } else if (method === "setCapacity") {
        if (p.pool === "heavy" && p.capacity > cores) return invalid(`Heavy capacity cannot exceed ${cores} CPU cores`);
        await persistConfig(p.pool === "heavy" ? { heavyCapacity: p.capacity } : p.pool === "service" ? { serviceCapacity: p.capacity } : { localModelCapacity: p.capacity });
        settings = await getSettings();
      }
      if (method === "done") {
        const outcome = client?.outcome;
        if (client?.setupError !== undefined) {
          if (!isSetupError(client.setupError) || outcome !== "setup-failed") return invalid("Invalid setupError or outcome");
          p.setupError = client.setupError;
        }
        if (client?.setupStep !== undefined) {
          const step = (SETUP_STEPS as readonly string[]).find(code => code === client.setupStep);
          if (!step || outcome !== "setup-failed") return invalid(`setupStep must be one of ${SETUP_STEPS.join(", ")} and goes only with outcome setup-failed`);
          p.setupStep = step;
        }
        if (outcome && !/[^a-z0-9:-]/.test(outcome) && (/^exit:[0-9]{1,3}$/.test(outcome)
          ? Number(outcome.slice(5)) <= 255 : ["cancelled", "setup-failed", "docker-clock"].includes(outcome))) {
          p.outcome = outcome;
        }
      }
      const { mirrorWaitSince, ...input } = p;
      const outcome = await transition({ ...input, type: method } as Input);
      if (outcome.ok && mirrorWaitSince !== undefined) {
        if (mirrorWaitSince) mirrorWaits.set(p.useId, { since: mirrorWaitSince, until: runtime.now() + MIRROR_WAIT_TTL_MS });
        else mirrorWaits.delete(p.useId);
      }
      return outcome.ok && p.placementWarning ? { ...outcome, warning: p.placementWarning } : outcome;
    } catch (error) { return invalid(String(error)); }
    });
    if (method !== "status" || !result.ok) return result;
    const snapshot = result.data as Omit<import("./contract.js").StatusView, "titles">;
    const ids = new Set([...snapshot.pools.flatMap(p => [...p.queue.map(r => r.threadId), ...p.leases.flatMap(l => [l.holderThreadId, l.ownerThreadId])]),
      ...snapshot.audit.flatMap(e => e.threadId ? [e.threadId] : [])]);
    const resolved = await Promise.all([...ids].map(async id => {
      let entry = titles.get(id);
      if (!entry || entry.until <= runtime.now()) {
        entry = { until: runtime.now() + 60000, value: lookup(id).then(thread => thread?.title ?? id).catch(() => id) };
        titles.delete(id);
        titles.set(id, entry);
        if (titles.size > 256) titles.delete(titles.keys().next().value!);
      }
      return [id, await entry.value] as const;
    }));
    if (!hostName || hostName.until <= runtime.now()) {
      const value = await deadline(bb.sdk.hosts.get({ hostId: localHostId })).then(host => host.name).catch(() => null);
      hostName = { until: runtime.now() + (value === null ? 30000 : 300000), value };
    }
    const localHostName = hostName.value;
    const leaseHosts = { [localHostId]: { pools: [...POOLS], name: localHostName, tools: settings.machineTools?.[localHostId] ?? [] },
      ...Object.fromEntries(Object.keys(settings.hosts).map(id => [id, { pools: ["heavy" as const], name: hostInfo.get(id)?.name ?? null, tools: settings.hosts[id].tools ?? [] }])) };
    return { ok: true, data: { ...snapshot, localHostName, leaseHosts, titles: Object.fromEntries(resolved) } };
  };
  const handlers = Object.fromEntries(Object.keys(inputs).map(method => [method, (p: unknown, ctx?: { experimental_signal?: AbortSignal }) => invoke(method as keyof RpcMethods, p, false, undefined, ctx?.experimental_signal)]));
  bb.rpc.register(rpcContract, { ...handlers,
    "config.get": async ({ projectId }: { projectId: string }) => projectGet(projectId),
    "config.set": async ({ projectId, value }: { projectId: string; value: "auto" | "local" }) => projectSet(projectId, value),
  } as unknown as Parameters<typeof bb.rpc.register<typeof rpcContract>>[1]);
  // Agent-facing rules live here, in the skill and in CLI help; keep the three in step.
  const TOOL_DESCRIPTIONS: Partial<Record<keyof RpcMethods, string>> = {
    request: "Queue a heavy, local-model or service slot for your thread and return at once (granted or queued). pool \"service\" holds a port for a long-lived light server on this Mac (a preview or dev server) without a heavy slot: no machine check, then `slots_port`. Example: {pool:\"heavy\", job:\"full test suite\", estMs:1200000} (estMs is milliseconds; estimates above maxEstimateMinutes, default 12 h, are refused). For a command, prefer the slots-run wrapper from `bb slots wrapper`; it waits and releases for you. local-model only: device pins a registered inference device (\"local\" = this Mac); without it the first free device is granted, then this Mac.",
    acquire: `Queue a use for a script and return a use ID at once. Renew with slots_heartbeatUse while it runs and finish with slots_done; an unrenewed use expires. Heavy placement overrides accept localReason ${LOCAL_OVERRIDE_REASONS.join(", ")}; an empty or unknown reason falls back to the project policy. Use targetHostId to acquire a heavy slot on a configured physical host without fallback; omit other placement fields. A thread can hold one heavy slot on each explicit target. local-model: device works as in slots_request.`,
    done: "Finish one of your uses. The lease is released when its last use is done.",
    detach: "Stop waiting for a queued use while keeping its queue place for one heartbeat interval.",
    heartbeatUse: "Renew one of your uses so it does not expire.",
    release: "Release one of your leases or cancel one of your queued requests: pass leaseId (a lease or request ID). Without leaseId it works only when you hold exactly one; pass all:true to release every lease and request of your thread.",
    heartbeat: "Extend every lease your thread holds; run it after an expiry warning if you are still working.",
    gate: "Read the machine check (memory free, load) for this host. Read-only.",
    status: "Read pools, leases, queue and recent events. Read-only. {mine: true} instead returns only your thread's requests, leases and uses on every machine (queued or granted, queue position, held/capacity, stored reason), a small answer: use it to check your own wait.",
    transfer: "Hand one of your leases to a child thread you spawned: toThreadId, and leaseId when you own more than one. The child's release returns it to you.",
    port: "Reserve a dev-server port; needs a lease held by your thread on this Mac (pool service for a long-lived server). Released with your last lease.",
    prioritize: "Manager only: change a queued request's priority (normal, high, urgent). Other agents must not call it; ask the manager.",
    revoke: "Manager only: take a lease back with a reason sent to the holder. Other agents must not call it; ask the manager.",
    grant: "Manager only: grant a queued request out of order; capacity and the machine check still apply. Other agents must not call it.",
    setCapacity: "Manager only: persist a pool's capacity; live leases are kept. Other agents must not call it.",
    log: "Read audit events (since, limit 1–1000). Read-only.",
    orphans: "Read the orphan-sweep report: per machine, processes left by finished slots-run uses (counters and at most 100 candidate rows). Report only; it never stops anything for you.",
    windowCheck: "Refresh and check one machine for an exclusive window. An optional leaseId excludes only your own heavy lease and its active uses. Returns blockers or a refusal; it does not stop processes.",
    placement: "Count heavy runs per machine and placement reason in a window (since, until in ms; default the last 24 h; projectId limits it to one BB project and reports the runs with no recorded project separately; summary: true returns only runs and slot time per machine and this Mac's avoidable share). Read-only.",
    clockRelease: "Manager only: release a machine's Docker clock hold (hostId, reason) after checking by hand that no clock step can still run there. Other agents must not call it.",
    config: "Read or change one setting: {operation:\"get\", key:\"loadMax\"} or {operation:\"set\", key:\"loadMax\", value:12}; unset resets to the machine default. Returns only that key. operation \"show\" without key lists all.",
    observer: "Show or change the manager (observer) thread and its event filter. Only the manager or owner changes it.",
  };
  const agentMethods = (Object.keys(inputs) as (keyof RpcMethods)[]).filter(method => !["settingsRead", "settingsWrite", "devices", "clockBegin", "clockStep", "clockEnd", "clockConfirm", "localModelReadiness", "input", "runRegister", "runBind", "cpu", "mirrorRecover", "explain"].includes(method));
  for (const method of agentMethods) {
    if (method === "status") {
      // Its own adapter: a supplied threadId reaches the server unchanged, so asking for another thread is refused instead of overwritten.
      bb.agents.registerTool({ name: "slots_status", description: TOOL_DESCRIPTIONS.status!,
        parameters: z.looseObject({ hostId: z.string().optional(), mine: z.boolean().optional() }),
        async execute(params, ctx) {
          const { hostId, mine, threadId } = params as { hostId?: string; mine?: boolean; threadId?: unknown };
          const host = hostId === undefined ? {} : { hostId };
          return JSON.stringify(await invoke("status", mine ? { ...host, mine, ...(threadId === undefined ? {} : { threadId }) } : host, false, undefined, ctx.signal, ctx.threadId));
        },
      });
      continue;
    }
    bb.agents.registerTool({ name: `slots_${method}`, description: TOOL_DESCRIPTIONS[method] ?? `Slots ${method}. Returns immediately.`,
      parameters: method === "windowCheck" ? inputs.windowCheck : z.object(Object.fromEntries(Object.entries(inputs[method].shape).filter(([key]) => key !== "threadId" && key !== "mirrorWaitSince").map(([key, schema]) => [key, key === "hostId" ? schema.optional() : schema]))),
      async execute(params, ctx) {
        const p = params as Record<string, unknown>;
        const threadId = ctx.threadId;
        const needsThread = "threadId" in inputs[method].shape;
        const result = await invoke(method, { ...p, ...(needsThread ? { threadId } : {}) }, "hostId" in inputs[method].shape && !["log", "windowCheck"].includes(method), undefined, ctx.signal, threadId);
        return JSON.stringify(result);
      },
    });
  }
  // The card of a run is the key that starts the calling thread's title.
  registerCli(bb, invoke, projectGet, projectSet, async threadId => cardKey((await deadline(lookup(threadId), 2500))?.title));
  registerRecoveryWait(bb);
  bb.agents.registerTool({ name: "slots_configGet", description: "Read one Slots setting, or all without key; changing settings is for the manager.",
    parameters: z.object({ key: z.enum(SETTING_KEYS).optional() }),
    async execute(params) { const key = (params as { key?: SettingKey }).key; return JSON.stringify(await invoke("config", { operation: key ? "get" : "show", ...(key ? { key } : {}) }, false)); } });
  // Admin tools go only to the observer (the manager); explicit is loaded before this runs, so a cold start already knows it.
  bb.agents.configure(context => {
    const admin = observerSnapshot === context.thread.id && context.thread.id !== "";
    return { tools: admin ? agentMethods.map(m => `slots_${m}`) : [...agentMethods.filter(m => !ADMIN_TOOLS.has(m)).map(m => `slots_${m}`), "slots_configGet"], skills: ["slots"] };
  });
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, ({ thread }) => serial(async () => {
    await initialize();
    await clearRecipients(new Set([thread.id]));
    await transition({ type: "threadEnded", threadId: thread.id, reason: event === "thread.archived" ? "archived" : "deleted" });
    await orphans.threadEnded(thread.id);
  }));
  bb.events.on("thread.active", ({ thread }) => serial(async () => {
    await initialize();
    if (state.leases.some(l => l.holderThreadId === thread.id)) await transition({ type: "heartbeat", threadId: thread.id });
  }));
  const watcher = createWatcher({ sdk: bb.sdk, hostId: () => localHostId, dataDir: () => dataDir, enabled: () => initialized && settings.watchPolicy !== "off" && !disposed,
    now: runtime.now, collector: runtime.watchCollector, realpath: runtime.realpath, warn: error => bb.log.warn(`Slots watcher: ${String(error)}`),
    preview: usage => serial(async () => (await routedApply(usage, routed => apply(state, usage, { now: runtime.now(), settings: routed }))).change.effects),
    commit: async (usage, verified, signal) => {
      const pending: Extract<Effect, { type: "notify" }>[] = [];
      await serial(async () => transition(usage, false, verified, pending));
      for (const effect of pending) {
        if (signal.aborted || disposed || settings.watchPolicy === "off") break;
        // These sends start after the queue is free, so the route may have changed since the engine chose it; sendNotification asks again before it writes.
        await sendNotification(effect);
      }
    },
  });
  for (const event of ["thread.created", "thread.archived", "thread.unarchived", "thread.deleted"] as const) bb.events.on(event, () => { watcher.invalidate(); });
  bb.background.service("watcher", { async start(signal) {
    if (settings.watchPolicy !== "off") await serial(initialize).catch(error => bb.log.warn(`Slots watcher initialization: ${String(error)}`));
    await watcher.start(signal);
  } });
  function dockerWork(hostId: string) {
    const leases = state.leases.filter(lease => lease.hostId === hostId && lease.pool !== "local-model");
    const requests = state.requests.filter(request => request.hostId === hostId && request.pool === "heavy");
    return { leases, requests };
  }

  /** Retry times of failed deliveries by host and recipient: one host's failure never delays another's. */
  const dockerFailedDelivery = new Map<string, number>();
  const failedKey = (hostId: string, id: string) => `${hostId}\n${id}`;
  const clearFailed = (hostId: string) => { for (const key of dockerFailedDelivery.keys()) if (key.startsWith(`${hostId}\n`)) dockerFailedDelivery.delete(key); };

  async function notifyDocker(hostId: string, health: DockerHealth, signal: AbortSignal, current: () => boolean) {
    const { leases, requests } = dockerWork(hostId);
    const managers = new Map((native.dockerHealthManagers ?? "").split(",").filter(Boolean).map(entry => {
      const [project, thread] = entry.split("=");
      return [project, thread] as const;
    }));
    const byId = async (id: string) => {
      try {
        const thread = await deadline(lookup(id), 2500);
        return thread && !thread.archivedAt && !thread.deletedAt && thread.status !== "stopping" ? thread : null;
      } catch { return null; }
    };
    const owners = new Set([...leases.map(lease => lease.ownerThreadId), ...requests.map(request => request.threadId)]);
    const projects = await Promise.all([...owners].map(id => byId(id)));
    const resolved = new Map(await Promise.all([...managers].map(async ([project, fallback]) => {
      const result = await projectManager(project);
      const id = result?.status === "assigned" ? result.manager.threadId : fallback;
      return [project, (await byId(id))?.projectId === project ? id : null] as const;
    })));
    const general = (await effectiveObserver()).threadId;
    const eligible = new Set([...resolved.values()].filter((id): id is string => id !== null));
    if (general) eligible.add(general);
    const targets = new Set<string>(Object.keys(health.recipients).filter(id => eligible.has(id)));
    await Promise.all(projects.map(async owner => {
      if (!owner?.projectId) return;
      const manager = resolved.get(owner.projectId);
      if (manager && (await byId(manager))?.projectId === owner.projectId) targets.add(manager);
    }));
    if (!targets.size && general && await byId(general)) targets.add(general);
    if (signal.aborted || !current()) return health;
    const now = runtime.now();
    const drained = leases.length === 0;
    const recipients = { ...health.recipients };
    let failed = false;
    await Promise.all([...targets].map(async id => {
      const previous = recipients[id];
      if (previous && !(drained && !previous.drained) && now - previous.at < DOCKER_HEALTH_REMINDER) return;
      const retryAt = dockerFailedDelivery.get(failedKey(hostId, id));
      if (retryAt !== undefined && now < retryAt) { failed = true; return; }
      if (!await byId(id)) {
        failed = true;
        dockerFailedDelivery.set(failedKey(hostId, id), now + DOCKER_HEALTH_RETRY);
        return;
      }
      const files = health.files ? `${health.files.used}/${health.files.limit} open file entries on macOS` : "macOS file-table reading unavailable";
      const text = [
        `Docker health hold on \`${hostId}\` (${dockerHealthReasons(health).join(", ")}).`,
        `${files}. This reading alone does not establish that Docker caused file pressure.`,
        `${leases.length} active Slots heavy/service leases and ${requests.length} queued heavy requests.`,
        "Verify that Docker work outside Slots has also drained before coordinating any restart. Slots does not restart Docker or remove containers.",
      ].join("\n\n");
      try {
        await sendOrAppend(bb, { threadId: id, text, guard: call => deadline(call, 2500) });
        recipients[id] = { at: now, drained };
        dockerFailedDelivery.delete(failedKey(hostId, id));
      } catch (error) {
        failed = true;
        dockerFailedDelivery.set(failedKey(hostId, id), now + DOCKER_HEALTH_RETRY);
        bb.log.warn(`Slots Docker health notification failed for ${id}: ${String(error)}`);
      }
    }));
    return { ...health, recipients, drained, delivery: !Object.keys(recipients).length ? "nobody-notified" : failed ? "partial" : "notified" } as const;
  }

  /** This Mac (its own settings) and the configured machines (host_id=mode:profile[:prefix]); a machine outside remoteHosts or without an entry has no target. */
  interface DockerTarget { hostId: string; remote: boolean; requested: DockerHealthMode; socket: string; prefix: string; profile: string; entry: string }
  function dockerTargets(config: typeof native): DockerTarget[] {
    const remote = parseDockerRemote(config.dockerHealthRemote ?? "");
    return [
      { hostId: localHostId, remote: false, requested: config.dockerHealthMode as DockerHealthMode, socket: config.dockerHealthSocket ?? "", prefix: config.dockerHealthTestPrefix ?? "", profile: "", entry: "" },
      ...Object.keys(settings.hosts).flatMap(hostId => {
        const entry = remote.get(hostId);
        return entry ? [{ hostId, remote: true, requested: entry.mode, socket: "", prefix: entry.prefix ?? config.dockerHealthTestPrefix ?? "", profile: entry.profile, entry: entry.entry }] : [];
      }),
    ];
  }
  let dockerClient: ReturnType<typeof bb.hosts.experimental_client<typeof slotsHostContract>> | undefined;
  const dockerProbeCall = runtime.dockerProbe ?? ((hostId, input, signal) => (dockerClient ??= bb.hosts.experimental_client({ contract: slotsHostContract })).call("dockerHealth", input, { hostId, timeoutMs: 5000, signal }));
  const reclaimCall = runtime.reclaimDisk ?? ((hostId, input, signal) => (dockerClient ??= bb.hosts.experimental_client({ contract: slotsHostContract })).call("reclaimDisk", input, { hostId, timeoutMs: 65_000, signal }));
  const recoverCall = runtime.mirrorRecover ?? ((hostId, input, signal) => (dockerClient ??= bb.hosts.experimental_client({ contract: slotsHostContract })).call("mirrorRecover", input, { hostId, timeoutMs: recoverHostCallMs(input.mode), signal }));
  const inputCleanupCall = runtime.inputCleanup ?? ((hostId, input, signal) => (dockerClient ??= bb.hosts.experimental_client({ contract: slotsHostContract })).call("inputCleanup", input, { hostId, timeoutMs: 15000, signal }));
  /** The SDK reports a host-call timeout as a failed call (an unrecognized server code arrives as `unknown_error` with `serverCode`, or as an abort), so a timeout is told by its code, status or name; every other transport failure is unreachable. */
  function classifyProbeError(error: unknown, signal: AbortSignal): DockerUnknownCode {
    const e = (error ?? {}) as { code?: unknown; serverCode?: unknown; status?: unknown; name?: unknown; message?: unknown };
    const label = [e.code, e.serverCode, e.name].filter((v): v is string => typeof v === "string").join(" ");
    if (error instanceof DeadlineError || signal.aborted || e.status === 408 || e.status === 504 || /timeout|timed[ -]?out|ETIMEDOUT|AbortError/i.test(label) || (typeof e.message === "string" && /timed[ -]?out/i.test(e.message))) return "timeout";
    if (e.code === "unknown_method") return "unsupported-entry";
    if (e.code === "invalid_output" || e.code === "invalid_response" || e.code === "non_json_result") return "invalid-sample";
    return "unreachable";
  }
  /** One request per machine per cycle, 5 s at most; an answer or the reason there is none. */
  async function remoteDockerSample(target: DockerTarget, signal: AbortSignal): Promise<DockerSample & { received: boolean }> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const probe = await deadline(dockerProbeCall(target.hostId, { profile: target.profile, prefix: target.prefix }, controller.signal), 5000);
      return { files: probe.files, containers: probe.containers, received: true, unknown: { ...(probe.filesUnknown ? { files: probe.filesUnknown } : {}), ...(probe.containersUnknown ? { containers: probe.containersUnknown } : {}) } };
    } catch (error) {
      const code = classifyProbeError(error, controller.signal);
      return { files: null, containers: null, received: false, unknown: { files: code, containers: code } };
    } finally { controller.abort(); signal.removeEventListener("abort", stop); }
  }

  /** One machine's Docker health cycle. The probe runs outside the queue; its answer is applied under it only while the configuration and the machine's entry are the ones the cycle started with. */
  async function dockerStep(target: DockerTarget, config: typeof native, thresholds: { enter: number; recover: number }, validThresholds: boolean, signal: AbortSignal) {
    const { hostId } = target;
    const current = () => native === config && !signal.aborted && (!target.remote || dockerTargets(native).some(other => other.hostId === hostId && other.entry === target.entry));
    const enabled = target.requested !== "off";
    if (!enabled && !(initialized && state.hosts[hostId]?.dockerHealth)) return;
    const start = await serial(async () => {
      await initialize();
      const h = state.hosts[hostId];
      return { idle: !dockerWork(hostId).leases.length, grant: h?.lastDockerLeaseGrant ?? 0, prior: h?.dockerHealth };
    });
    if (!enabled) {
      await serial(async () => {
        if (current() && state.hosts[hostId]?.dockerHealth) {
          await transition({ type: "dockerHealth", hostId, event: { mode: "off" }, reason: "Docker health disabled" });
          clearFailed(hostId);
        }
      });
      return;
    }
    const mode = target.requested;
    const observerId = (await effectiveObserver()).threadId;
    const observer = observerId ? await lookup(observerId).catch(() => null) : null;
    const canHold = start.prior?.mode === "hold" || observer && !observer.archivedAt && !observer.deletedAt && observer.status !== "stopping";
    const effectiveMode = mode === "hold" && canHold ? "hold" : "observe";
    const result: DockerSample & { received?: boolean } = target.remote ? await remoteDockerSample(target, signal)
      : await (runtime.dockerSample ?? dockerSample)(target.socket, target.prefix, runtime.now(), signal);
    const next = await serial(async () => {
      if (!current()) return;
      const h = state.hosts[hostId];
      const prior = h?.dockerHealth;
      const live = new Set(dockerWork(hostId).leases.flatMap(lease => [lease.id, ...(lease.uses ?? []).map(use => use.id)]));
      const lastGrant = h?.lastDockerLeaseGrant ?? 0;
      const note = mode === "hold" && !canHold ? "Hold requires a reachable observer; observing only" : null;
      const health = withObservation(evaluateDocker(prior, effectiveMode, result, thresholds.enter, thresholds.recover, live, lastGrant, start.idle && start.grant === lastGrant, runtime.now()),
        prior, result, result.received ?? true, runtime.now(), note);
      const reasons = dockerHealthReasons(health);
      const outcome = note ?? (reasons.length ? effectiveMode === "observe" ? "Would hold" : "Holding new heavy work" : "Sample");
      const thresholdWarning = validThresholds ? null
        : `Recovery threshold must be lower than the hold threshold; using ${thresholds.recover}% / ${thresholds.enter}%`;
      const healthWithWarning = { ...health, thresholdWarning };
      const reason = thresholdWarning ? `${outcome}. ${thresholdWarning}` : outcome;
      const observed = health.observed!;
      await transition({ type: "dockerHealth", hostId, health: healthWithWarning, reason, event: {
        mode: effectiveMode, files: result.files, reasons, received: observed.received, containers: observed.staleCount,
        ...(observed.filesUnknown ? { filesUnknown: observed.filesUnknown } : {}), ...(observed.containersUnknown ? { containersUnknown: observed.containersUnknown } : {}),
      } });
      return healthWithWarning;
    });
    if (next && (next.mode !== "hold" || !dockerHealthReasons(next).length)) clearFailed(hostId);
    if (next?.mode === "hold" && dockerHealthReasons(next).length) {
      const notified = await notifyDocker(hostId, next, signal, () => current() && target.requested === "hold");
      // The Docker Desktop descriptor count exists only on this Mac.
      const attribution = !target.remote && next.fileTable.active && !start.prior?.fileTable.active
        ? await (runtime.dockerDesktopDescriptors ?? dockerDesktopDescriptors)(target.socket, signal)
        : next.vmDescriptors;
      await serial(async () => {
        if (!current()) return;
        await transition({ type: "dockerHealth", hostId, health: { ...notified, vmDescriptors: attribution },
          ...(notified.delivery !== next.delivery || attribution !== next.vmDescriptors ? {
            event: { mode: "hold", files: next.files, reasons: dockerHealthReasons(next) },
            reason: `${notified.delivery}${attribution === null ? "" : ` · Docker Desktop VM: ${attribution} numeric descriptors`}`,
          } : {}) });
      });
    }
  }

  /** A machine that left remoteHosts or lost its Docker entry gets the same off transition as a disabled one: state, hold and delivery are cleared and the audit records it. */
  async function dockerSweep(config: typeof native, signal: AbortSignal) {
    await serial(async () => {
      if (native !== config || signal.aborted) return;
      const targets = dockerTargets(config);
      for (const hostId of Object.keys(state.hosts)) {
        if (hostId === localHostId || !state.hosts[hostId].dockerHealth || targets.some(target => target.hostId === hostId)) continue;
        await transition({ type: "dockerHealth", hostId, event: { mode: "off" }, reason: Object.hasOwn(settings.hosts, hostId) ? "Docker health setting removed" : "Machine removed from remoteHosts" });
        clearFailed(hostId);
      }
    });
  }

  bb.background.service("docker-health", { async start(signal) {
    let thresholds = { enter: 70, recover: 60 };
    while (!signal.aborted) {
      try {
        const config = native;
        const enter = config.dockerHealthEnterPct ?? 70, recover = config.dockerHealthRecoverPct ?? 60;
        const validThresholds = recover < enter;
        if (validThresholds) thresholds = { enter, recover };
        if (initialized || dockerTargets(config).some(target => target.requested !== "off")) {
          await serial(initialize);
          await dockerSweep(config, signal);
        }
        // Machines in parallel and outside the queue: a slow or unreachable one never delays another's probe.
        await Promise.all(dockerTargets(config).map(target => dockerStep(target, config, thresholds, validThresholds, signal)
          .catch(error => { if (!signal.aborted) bb.log.warn(`Slots Docker health ${target.hostId}: ${String(error)}`); })));
      } catch (error) {
        if (!signal.aborted) bb.log.warn(`Slots Docker health: ${String(error)}`);
      }
      await sleep(DOCKER_HEALTH_INTERVAL, undefined, { signal }).catch(() => {});
    }
  } });
  bb.background.service("orphans", { async start(signal) {
    while (!signal.aborted) {
      try {
        if ((native.orphanMode ?? "report") !== "off") { await serial(initialize); await orphans.sync(); void orphans.runDue().catch(error => { if (!signal.aborted) bb.log.warn(`Slots orphan sweep: ${String(error)}`); }); }
      } catch (error) { if (!signal.aborted) bb.log.warn(`Slots orphan sweep: ${String(error)}`); }
      await sleep(5000, undefined, { signal }).catch(() => {});
    }
  } });
  /** Machines are read where they are: this Mac in this process, the others through their host entry's `cpuSample`. */
  const cpuRead = runtime.cpuRead ?? ((hostId: string, signal: AbortSignal) => hostId === localHostId ? readCpuSample() : hostClient().call("cpuSample", {}, { hostId, timeoutMs: 5000, signal }));
  const cpuSampler = createCpuSampler({ now: runtime.now, monotonic: runtime.monotonic, hosts: () => localHostId ? [localHostId, ...Object.keys(settings.hosts)] : [],
    enabled: () => initialized && cpuSamplingOn() && !disposed, read: cpuRead, store: cpuStore, warn: message => bb.log.warn(message), ...(runtime.cpuSleep ? { sleep: runtime.cpuSleep } : {}) });
  bb.background.service("cpu", { async start(signal) {
    while (!signal.aborted) {
      try { await serial(initialize); break; }
      catch (error) { if (!signal.aborted) bb.log.warn(`Slots CPU series initialization: ${String(error)}`); await sleep(5000, undefined, { signal }).catch(() => {}); }
    }
    await cpuSampler.start(signal);
  } });
  bb.background.service("sampler", { async start(signal) {
    let lastSample = -Infinity;
    let lastTick = -Infinity;
    // Active holders are renewed before any tick that may expire their lease (a delayed sampler included).
    const renewActive = async () => {
      const now = runtime.now();
      for (const id of new Set(state.leases.filter(l => {
        const host = settingsFor(settings, l.hostId);
        return now - l.lastHeartbeatAt >= Math.min(60000, (host.leaseTtlMs - host.heartbeatIntervalMs) / 2);
      }).map(l => l.holderThreadId))) {
        try {
          const thread = await lookup(id);
          if (thread?.status === "active") await transition({ type: "heartbeat", threadId: id });
        } catch (error) { bb.log.warn(`Slots sampler lookup ${id} failed: ${String(error)}`); }
      }
    };
    while (!signal.aborted) {
      if (runtime.now() - lastTick >= 15000) await refreshObserver();
      // Outside the queue: an unreachable machine must not hold every call for the 5 s probe timeout.
      const probes = initialized && runtime.now() - lastTick >= 15000 ? probePresence() : undefined;
      /** Machines whose probe sample was already applied (without scheduling) the moment it arrived; the common pass leaves them out. */
      const applied = new Set<string>();
      // Every probe is applied under the queue as soon as it answers, scheduling deferred: a machine that reports low disk, or a failing load, is held back at once even while a
      // slow peer's 5 s timeout is still running, so no request can be admitted on the state from before that reading. An away machine also gets its own pass at once,
      // scoped to itself: the peers whose probes are pending are never granted on a stale reading.
      const probed = probes && await Promise.all(probes.map(async probe => {
        const result = await probe;
        await serial(async () => {
          await initialize(); settings = await getSettings();
          const raw = result.raw, id = result.hostId, away = presence.get(id)?.away === true;
          if (id === localHostId) {
            // This Mac is sampled by `sample()`, in its own pass; only an away reading is applied early.
            if (!away) return;
            await renewActive();
            await sample(false, { [id]: result.at }, true); lastSample = runtime.now();
            await transition({ type: "tick", hosts: [id] }, false, undefined, undefined, { [id]: result.at });
            applied.add(id);
            return;
          }
          if (!Object.hasOwn(settings.hosts, id)) return;
          const hasGate = raw?.memFreePct != null && raw.load1 != null;
          // Another machine is gated only by its own reading: without both metrics it gets no extra slot; its disk reading still counts, once, on its own.
          if (hasGate) {
            if (away) await renewActive();
            await transition({ type: "gateSample", hostId: id, memFreePct: raw!.memFreePct!, load1: raw!.load1!, ...(raw!.diskFreeBytes != null ? { diskFreeBytes: raw!.diskFreeBytes, diskAt: result.readAt } : {}), defer: true, at: runtime.now() }, false, undefined, undefined, away ? { [id]: result.at } : undefined);
          } else if (raw?.diskFreeBytes != null) await transition({ type: "diskSample", hostId: id, diskFreeBytes: raw.diskFreeBytes, at: result.readAt, defer: true });
          else return;
          applied.add(id);
          if (away) await transition({ type: "tick", hosts: [id] }, false, undefined, undefined, hasGate ? { [id]: result.at } : undefined);
        }).catch(error => bb.log.warn(`Slots probe pass ${result.hostId} failed: ${String(error)}`));
        return result;
      }));
      // A failing write (a full disk is the case that matters) must not end the sampler: the next pass tries again.
      await serial(async () => {
        await initialize(); settings = await getSettings();
        const now = runtime.now();
        if (now - lastTick >= 15000) {
          await renewActive();
          await refreshHosts();
          // The list carries each machine's name and connection; only a configured machine it does not name (or a failed list) is asked for by itself.
          for (const hostId of parseRemoteHosts(readValues().remoteHosts).map(([h]) => h)) {
            if (knownHosts.some(h => h.id === hostId)) continue;
            const info = await deadline(bb.sdk.hosts.get({ hostId })).then(h => ({ connected: h.status === "connected", name: h.name }), () => ({ connected: false, name: hostInfo.get(hostId)?.name ?? null }));
            hostInfo.set(hostId, info);
          }
          settings = await getSettings();
          // Other machines' check is their probe reading, applied above as each probe answered (deferred, so nothing was granted on a half-applied pass); a probe whose early
          // application failed is applied here. The local sample and the tick that follow schedule once, seeing every machine's new state.
          for (const { hostId, raw, readAt } of probed ?? []) {
            if (applied.has(hostId) || hostId === localHostId || !Object.hasOwn(settings.hosts, hostId)) continue;
            if (raw?.memFreePct != null && raw.load1 != null) await transition({ type: "gateSample", hostId, memFreePct: raw.memFreePct, load1: raw.load1, ...(raw.diskFreeBytes != null ? { diskFreeBytes: raw.diskFreeBytes, diskAt: readAt } : {}), defer: true, at: now });
            else if (raw?.diskFreeBytes != null) await transition({ type: "diskSample", hostId, diskFreeBytes: raw.diskFreeBytes, at: readAt, defer: true });
          }
        }
        if (now - lastSample >= (state.requests.length ? settings.gateIntervalMs : 60000)) { await sample(false); lastSample = now; }
        if (now - lastTick >= 15000) {
          await transition({ type: "tick" }); lastTick = now;
          // The digest covers everything since the last one, read from the audit files (14 days kept), even after a long pause.
          if (state.lastDigestAt === undefined || now - state.lastDigestAt >= DAY) {
            const since = state.lastDigestAt ?? now;
            const events = state.lastDigestAt === undefined ? [] : (await store.read(now, ["place", "clock-resync"], { since })).filter(event => event.at >= since);
            await transition({ type: "digest", hostId: localHostId, events });
          }
          await store.prune(now);
        }
      }).catch(error => { if (!disposed && !signal.aborted) bb.log.warn(`Slots sampler pass failed: ${String(error)}`); });
      const untilSample = lastSample + (state.requests.length ? settings.gateIntervalMs : 60000);
      await sleep(Math.max(1, Math.min(lastTick + 15000, untilSample) - runtime.now()), undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  } });
  bb.onDispose(async () => { disposed = true; watcher.dispose(); titles.clear(); await queue; });
  return { invoke, orphans };
}
