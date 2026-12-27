import { inputRootProblem } from "./input-roots.js";
import { dockerHealthSchema, dockerUnknownCodes } from "./docker-health.js";
import { z } from "zod";
import { MIRROR_KEY, RECOVER_MODES } from "./mirror-recover-schema.js";
import { CPU_CURSOR, CPU_PAGE_MAX } from "./cpu-series.js";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { POOLS, SERVICE_MAX, SETTING_KEYS, LOCAL_MODEL_MAX, OBSERVER_EVENTS, PATH_TRIGGERS, PATH_CLASSES, LOCAL_REASON_STATUSES, PLACE_REASONS, WRAPPER_REASONS, SETUP_STEPS, isSetupError, CLOCK_RESULTS, STEP_STATES, INPUT_REPORTS, INPUT_REFUSALS, INPUT_CLASSES, INPUT_LIMITS, INPUT_PENDING_CODES, type ObserverEvent, type RpcMethods, type State } from "./contract.js";
const id = z.string().trim().min(1).max(200);
const pool = z.enum(POOLS);
const priority = z.enum(["normal", "high", "urgent"]);
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const thread = { threadId: id };
const host = { hostId: id };
const device = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/, "Device name: 1–32 letters, digits, '.', '_' or '-'");
export const observerEventsSchema = z.string().refine(value => value.trim() === "" || value.split(",").every(name => OBSERVER_EVENTS.includes(name.trim() as ObserverEvent)), "Unknown observer event");
/** `event=thr_id[,event=thr_id]`: one recipient per observer event kind; empty = none. */
export const observerEventThreadsSchema = z.string().max(4000).refine(value => {
  const entries = value.split(",").map(e => e.trim()).filter(Boolean);
  const parts = entries.map(e => /^([a-z-]+)=([A-Za-z0-9_-]{1,200})$/.exec(e));
  return parts.every(m => m && OBSERVER_EVENTS.includes(m[1] as ObserverEvent)) && new Set(parts.map(m => m![1])).size === parts.length;
}, "Use event=thread_id, comma-separated, each known event at most once");
export const parseObserverEventThreads = (value: string): Partial<Record<ObserverEvent, string>> =>
  Object.fromEntries(observerEventThreadsSchema.parse(value).split(",").map(e => e.trim()).filter(Boolean).map(e => e.split("="))) as Partial<Record<ObserverEvent, string>>;
/** The canonical string of a route map, in `OBSERVER_EVENTS` order; empty when there are no routes. */
export const formatObserverEventThreads = (routes: Partial<Record<ObserverEvent, string>>): string =>
  OBSERVER_EVENTS.flatMap(event => routes[event] ? [`${event}=${routes[event]}`] : []).join(",");
/** `host_id=capacity[,host_id=capacity]`: other bb machines that may lease heavy work. */
export const remoteHostsSchema = z.string().max(4000).refine(value => {
  const ids = value.split(",").map(e => e.trim()).filter(Boolean).map(e => /^([A-Za-z0-9_-]{1,200})=(\d{1,4})$/.exec(e)?.[1]);
  return ids.every(Boolean) && new Set(ids).size === ids.length;
}, "Use host_id=capacity, comma-separated, each host once (e.g. host_example=4)");
/** `host_id=load limit`: same form as remoteHosts, each limit positive. */
export const remoteLoadSchema = remoteHostsSchema.refine(value => value.split(",").map(e => e.trim()).filter(Boolean).every(e => Number(e.split("=")[1]) > 0), "Each load limit must be positive");
export const parseRemoteHosts = (value: string): [string, number][] => value.split(",").map(e => e.trim()).filter(Boolean).map(e => { const [h, n] = e.split("="); return [h, Number(n)]; });
/** `host_id=mode:profile[:prefix]`: Docker health of other machines (mode off, observe or hold; the Colima profile; an optional test-container prefix that replaces the shared one). */
const DOCKER_REMOTE_ENTRY = /^([A-Za-z0-9_-]{1,200})=(off|observe|hold):([A-Za-z0-9_-]{1,64})(?::([A-Za-z0-9_.-]{1,64}))?$/;
export const dockerRemoteSchema = z.string().max(4000).refine(value => {
  const entries = value.split(",").map(e => e.trim()).filter(Boolean).map(e => DOCKER_REMOTE_ENTRY.exec(e)?.[1]);
  return entries.every(Boolean) && new Set(entries).size === entries.length;
}, "Use host_id=mode:profile[:prefix], comma-separated, each host once (e.g. host_example=observe:default)");
export interface DockerRemoteEntry { mode: "off" | "observe" | "hold"; profile: string; prefix?: string; entry: string }
export const parseDockerRemote = (value: string): Map<string, DockerRemoteEntry> => new Map(value.split(",").map(e => e.trim()).filter(Boolean).flatMap(entry => {
  const match = DOCKER_REMOTE_ENTRY.exec(entry);
  return match ? [[match[1], { mode: match[2] as DockerRemoteEntry["mode"], profile: match[3], ...(match[4] ? { prefix: match[4] } : {}), entry }] as const] : [];
}));
export const deviceHostsSchema = z.string().max(4000).refine(value => {
  const entries = value.split(",").map(e => e.trim()).filter(Boolean);
  const names = entries.map(e => /^([A-Za-z0-9][A-Za-z0-9._-]{0,31})=[A-Za-z0-9_-]{1,200}$/.exec(e)?.[1]);
  return names.every(Boolean) && new Set(names).size === names.length && !names.includes("local");
}, "Use device=host_id, comma-separated, each device once");
export const parseDeviceHosts = (value: string): Record<string, string> => Object.fromEntries(value.split(",").map(e => e.trim()).filter(Boolean).map(e => e.split("=")));
export const machineToolsSchema = z.string().max(4000).refine(value => {
  const entries = value.split(";").map(e => e.trim()).filter(Boolean);
  const ids = entries.map(e => /^([A-Za-z0-9_-]{1,200})=(?:[a-z0-9-]+(?:,[a-z0-9-]+)*)?$/.exec(e)?.[1]);
  return ids.every(Boolean) && new Set(ids).size === ids.length;
}, "Use host_id=tool,tool; host_other=tool with lowercase tool names");
export const parseMachineTools = (value: string): Record<string, string[]> => Object.fromEntries(value.split(";").map(e => e.trim()).filter(Boolean).map(e => { const [host, tools] = e.split("="); return [host, tools ? tools.split(",") : []]; }));
/** Absolute folders the operator approves as sources of carried inputs, comma-separated; each must be a dedicated staging folder (see `inputRootProblem`). */
export const inputRootsSchema = z.string().max(2000).superRefine((value, context) => {
  parseInputRoots(value).forEach((root, index) => {
    const problem = /^\/[^/\0\n\r,]+(?:\/[^/\0\n\r,]+)*$/.test(root) && root.split("/").every(part => part !== "." && part !== "..") ? inputRootProblem(root) : "not an absolute folder without . or .. segments";
    if (problem) context.addIssue({ code: "custom", message: `Folder ${index + 1} is not a dedicated staging folder: ${problem}. Use one folder made for staging copies, such as /srv/slots-inputs` });
  });
});
export const parseInputRoots = (value: string): string[] => value.split(",").map(e => e.trim()).filter(Boolean);
/** One saved record of a carried input copy; read back strictly, since the cleaner is handed its use and machine. */
export const inputRecordSchema = z.object({ useId: z.string().regex(/^use-\d{1,18}$/), leaseId: id, hostId: id, threadId: id, projectId: id.optional(), files: z.number().int().min(0).max(INPUT_LIMITS.files), bytes: z.number().int().min(0).max(INPUT_LIMITS.bytes), at: time,
  status: z.enum(["staged", "cleanup", "pending"]), attempts: z.number().int().min(0).max(1000), nextAt: time.optional(), lastAt: time.optional(), code: z.enum(INPUT_PENDING_CODES).optional() }).strict();
const placeReason = z.enum(PLACE_REASONS);
const placement = z.enum(["local", "remote"]);
const range = z.tuple([z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)]);
const clockToken = z.string().regex(/^[a-z0-9]{24}$/);
const clockRecord = z.object({ result: z.enum(CLOCK_RESULTS), stepState: z.enum(STEP_STATES).optional(), token: clockToken.optional(), beforeUs: range.optional(), afterUs: range.optional(), offsetUs: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).optional(), detail: z.string().max(200).optional() }).strict();
const needs = z.array(z.string().regex(/^[a-z0-9-]+$/).max(64)).max(64);
export const parseObserverEvents = (value: string): ObserverEvent[] => [...new Set(observerEventsSchema.parse(value).split(",").map(name => name.trim()).filter(Boolean))] as ObserverEvent[];
/** Drops what releases before 0.50.0 saved for the removed queue-wait and machine-busy notices, before the config is validated. */
export function dropRetiredSettings(config: unknown): unknown {
  const values = (config as { values?: unknown } | null | undefined)?.values;
  if (!values || typeof values !== "object") return config;
  const { observerQueueWaitMinutes: _wait, observerGateHoldMinutes: _hold, ...kept } = values as Record<string, unknown>;
  for (const key of ["observerEvents", "observerEventThreads"]) {
    const list = kept[key];
    if (typeof list === "string") kept[key] = list.split(",").filter(entry => entry.split("=")[0]!.trim() !== "queue-wait").join(",");
  }
  return { ...(config as object), values: kept };
}
export const inputs = {
  // Exact, case-sensitive acquire values: no trimming, no default host.
  localModelReadiness: z.object({ hostId: z.string().min(1).max(200), device: z.string().min(1).max(200) }).strict(),
  settingsRead: z.object({}).strict(),
  settingsWrite: z.object({ values: z.partialRecord(z.enum(SETTING_KEYS), z.union([z.number(), z.string()])).optional(), unset: z.array(z.enum(SETTING_KEYS)).optional() }).strict(),
  config: z.object({ operation: z.enum(["show", "get", "set", "unset"]).default("show"), key: z.enum(SETTING_KEYS).optional(), value: z.union([z.number(), z.string()]).optional(), callerThreadId: z.string().optional() }).strict(),
  observer: z.object({ projectId: id.optional(), threadId: id.optional(), self: z.boolean().optional(), toThreadId: id.optional(), clear: z.boolean().optional(), events: observerEventsSchema.optional(), event: z.enum(OBSERVER_EVENTS).optional(), eventThread: z.string().trim().max(200).optional() }).strict().refine(p => Number(!!p.self) + Number(!!p.toThreadId) + Number(!!p.clear) <= 1 && (!p.self || !!p.threadId), "Choose self, target thread or clear; self requires a caller")
    .refine(p => (p.event === undefined) === (p.eventThread === undefined), "event and eventThread go together")
    .refine(p => p.event === undefined || (!p.self && !p.toThreadId && !p.clear && p.events === undefined), "A per-event recipient is changed alone; pass event and eventThread without the other options"),
  request: z.object({ ...thread, ...host, pool, job: z.string().trim().min(1).max(2000), estMs: time.positive(), priority: priority.optional(), device: device.optional(), wait: z.literal(false).optional(), timeoutMs: time.optional() }).strict(),
  acquire: z.object({ ...thread, ...host, targetHostId: id.optional(), pool, job: z.string().trim().min(1).max(2000), estMs: time.positive(), priority: priority.optional(), device: device.optional(), spill: z.boolean().optional(), place: z.enum(["auto", "local", "project"]).optional(), needs: needs.optional(), why: z.enum(WRAPPER_REASONS).optional(), localReason: z.string().optional(), retryOf: id.optional(), clockCheck: z.boolean().optional() }).strict(),
  runBind: z.object({ ...thread, useId: id, regId: z.string().regex(/^reg-[a-z0-9]{24}$/), pid: z.number().int().min(2), launcherPid: z.number().int().min(2), why: z.enum(["ps", "runs-dir", "write", "other"]).optional() }).strict(),
  runRegister: z.object({ ...thread, useId: id, hostId: id.optional() }).strict(),
  orphans: z.object({}).strict(),
  orphansRefresh: z.object({ hostId: id.optional() }).strict(),
  mirrorRecover: z.object({ ...host, mode: z.enum(RECOVER_MODES), key: z.string().regex(MIRROR_KEY).optional() }).strict().refine(p => (p.mode === "list") === (p.key === undefined), "list takes no key; plan and apply need one"),
  windowCheck: z.object({ hostId: id, leaseId: id.optional() }).strict(),
  cpu: z.object({ hostId: id.optional(), since: time.optional(), until: time.optional(), limit: z.number().int().min(1).max(CPU_PAGE_MAX).optional(), cursor: z.string().regex(CPU_CURSOR).optional() }).strict()
    .refine(p => p.cursor === undefined || p.hostId !== undefined, "cursor goes with hostId: each machine has its own cursor")
    .refine(p => p.since === undefined || p.until === undefined || p.since <= p.until, "since is after until"),
  done: z.object({ ...thread, useId: id }).strict(),
  detach: z.object({ ...thread, useId: id }).strict(),
  heartbeatUse: z.object({ ...thread, useId: id, mirrorWaitSince: time.optional() }).strict(),
  release: z.object({ ...thread, leaseId: id.optional(), all: z.boolean().optional() }).strict(),
  heartbeat: z.object(thread).strict(), gate: z.object({ ...thread, ...host }).strict(),
  status: z.object({ hostId: id.optional(), mine: z.boolean().optional(), threadId: id.optional() }).strict().refine(p => p.mine || p.threadId === undefined, "threadId goes only with mine"),
  transfer: z.object({ ...thread, toThreadId: id, leaseId: id.optional() }).strict(),
  port: z.object({ ...thread, ...host, probe: z.boolean().optional() }).strict(),
  prioritize: z.object({ requestId: id, priority }).strict(),
  revoke: z.object({ leaseId: id, reason: z.string().trim().min(1).max(2000) }).strict(),
  grant: z.object({ requestId: id }).strict(),
  setCapacity: z.object({ ...host, pool, capacity: z.number().int().min(0).max(10000), withModel: z.boolean().optional() }).strict().refine(p => p.pool !== "local-model" || p.capacity <= LOCAL_MODEL_MAX, { message: `Local model capacity cannot exceed ${LOCAL_MODEL_MAX}`, path: ["capacity"] }).refine(p => p.pool !== "service" || p.capacity <= SERVICE_MAX, { message: `Service capacity cannot exceed ${SERVICE_MAX}`, path: ["capacity"] }),
  log: z.object({ since: time.optional(), hostId: id.optional(), limit: z.number().int().min(1).max(1000).optional() }).strict(),
  placement: z.object({ since: time.optional(), until: time.optional(), projectId: id.optional(), summary: z.boolean().optional() }).strict(),
  explain: z.object({ useId: id }).strict(),
  clockBegin: z.object({ ...thread, useId: id }).strict(),
  clockStep: z.object({ ...thread, useId: id, profile: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), machineId: z.string().regex(/^[0-9a-f]{32}$/) }).strict(),
  clockEnd: z.object({ ...thread, useId: id, result: z.enum(["in-range", "synced", "still-skewed", "failed", "skipped"]), stepState: z.enum(STEP_STATES), beforeUs: range.optional(), afterUs: range.optional(), offsetUs: clockRecord.shape.offsetUs, detail: z.string().trim().max(200).optional() }).strict(),
  clockConfirm: z.object({ ...thread, useId: id, token: clockToken }).strict(),
  clockRelease: z.object({ ...host, reason: z.string().trim().min(1).max(2000) }).strict(),
  input: z.object({ ...thread, useId: id, event: z.enum(INPUT_REPORTS), files: z.number().int().min(0).max(INPUT_LIMITS.files).optional(), bytes: z.number().int().min(0).max(INPUT_LIMITS.bytes).optional(), classes: z.array(z.enum(INPUT_CLASSES)).max(INPUT_CLASSES.length).optional(), reason: z.enum(INPUT_REFUSALS).optional() }).strict()
    .refine(p => (p.event === "refused") === (p.reason !== undefined), "reason goes with, and only with, event refused"),
  devices: z.object({ hostId: id.optional(), devices: z.array(z.object({ name: device, capacity: z.number().int().min(0).max(100).default(1) }).strict()).max(32).optional() }).strict(),
};
// The engine produces typed JSON results; input schemas are the trust boundary.
function method<K extends keyof RpcMethods>(key: K) {
  return { input: inputs[key], output: z.custom<RpcMethods[K]["output"]>() };
}
export const rpcContract = defineRpcContract({
  "config.get": { input: z.object({ projectId: id, key: z.literal("placement").optional() }).strict(), output: z.object({ placement: z.enum(["auto", "local"]) }) },
  "config.set": { input: z.object({ projectId: id, key: z.literal("placement"), value: z.enum(["auto", "local"]) }).strict(), output: z.object({ placement: z.enum(["auto", "local"]) }) },
  config: method("config"), settingsRead: method("settingsRead"), settingsWrite: method("settingsWrite"),
  observer: method("observer"), request: method("request"), acquire: method("acquire"), done: method("done"), detach: method("detach"), heartbeatUse: method("heartbeatUse"), release: method("release"), heartbeat: method("heartbeat"),
  gate: method("gate"), status: method("status"), localModelReadiness: method("localModelReadiness"), transfer: method("transfer"), port: method("port"),
  prioritize: method("prioritize"), revoke: method("revoke"), grant: method("grant"), setCapacity: method("setCapacity"), log: method("log"), devices: method("devices"), placement: method("placement"), explain: method("explain"), cpu: method("cpu"),
  clockBegin: method("clockBegin"), clockStep: method("clockStep"), clockEnd: method("clockEnd"), clockConfirm: method("clockConfirm"), clockRelease: method("clockRelease"), input: method("input"), runRegister: method("runRegister"), runBind: method("runBind"), orphans: method("orphans"), orphansRefresh: method("orphansRefresh"), mirrorRecover: method("mirrorRecover"), windowCheck: method("windowCheck"),
});
const placementMetadata = { projectId: id.optional(), trigger: z.enum(PATH_TRIGGERS).optional(), pathClass: z.enum(PATH_CLASSES).optional(), gitRootLookup: z.literal("failed").optional(), localReasonStatus: z.enum(LOCAL_REASON_STATUSES).optional(), localReason: z.string().optional(), commandName: z.string().optional() };
const use = z.object({ id, ...placementMetadata, job: z.string().optional(), threadId: id, startedAt: time, expiresAt: time, why: z.enum([...WRAPPER_REASONS, "project", "direct"]).optional(), retryOf: id.optional(), placeReason: placeReason.optional(), estMs: time.positive().optional(), clock: z.enum(["pending", "done"]).optional() });
const useFields = { uses: z.array(use).default([]), autoRelease: z.boolean().default(false), graceUntil: time.nullable().default(null) };
// State saved before 0.50.0 has `queueWaitAlerted`; the request object is strict, so it is accepted and dropped.
const request = inputs.request.omit({ wait: true, timeoutMs: true }).extend({ id, targetOriginHostId: id.optional(), createdAt: time, priority, queueWaitAlerted: z.boolean().optional(), projectId: id.optional(), spill: z.boolean().optional(), place: z.enum(["auto", "local"]).optional(), needs: needs.optional(), clockCheck: z.boolean().optional(), ...useFields })
  .transform(({ queueWaitAlerted: _, ...saved }) => saved);
const lease = z.object({ id, requestId: id, hostId: id, pool, slotIndex: time, ownerThreadId: id, holderThreadId: id,
  job: z.string(), estMs: time.positive(), grantedAt: time, lastHeartbeatAt: time, expiresAt: time, warnedAt: time.nullable(), device: device.optional(), homeHostId: id.optional(), explicitHost: z.literal(true).optional(), away: z.literal(true).optional(), short: z.literal(true).optional(), placement: placement.optional(), placeReason: placeReason.optional(), preferHost: id.optional(), idle: z.object({ since: time.nullable(), alerted: z.boolean() }).optional(), holdingSince: time.optional(), ...useFields });
const readings = z.object({ memFreePct: z.number().min(0).max(100), load1: z.number().nonnegative(), at: time, passed: z.boolean() });
const auditEvent = z.object({ ...placementMetadata, timed: z.literal(true).optional(), outcome: z.string().optional(), setupStep: z.enum(SETUP_STEPS).optional(), setupError: z.string().refine(isSetupError).optional(), placementShadow: z.enum(["needs-git", "needs-input", "needs-transport", "preferred-unavailable", "preferred-candidate"]).optional(), seq: time, at: time, type: z.enum(["request", "grant", "release", "expire", "warn", "revoke", "use-expired", "use-dropped", "unclaimed", "transfer", "gate", "prioritize", "capacity", "port", "port-release", "queue-wait", "gate-hold", "observer", "unleased-load", "idle-lease", "place", "place-end", "avoidable-local", "clock-resync", "placement-digest", "local-override-ignored", "docker-health", "wrapper-refused", "input", "orphan", "disk-hold", "disk-clear", "disk-reclaim"]), orphan: z.object({ regId: z.string(), stage: z.string(), result: z.string(), pgid: time.optional(), members: time.optional() }).optional(), files: time.optional(), bytes: time.optional(), dockerHealth: z.object({ mode: z.enum(["off", "observe", "hold"]), files: z.object({ used: time, limit: time }).nullable().optional(), reasons: z.array(z.string()).optional(), received: z.boolean().optional(), containers: time.nullable().optional(), filesUnknown: z.enum(dockerUnknownCodes).optional(), containersUnknown: z.enum(dockerUnknownCodes).optional() }).optional(), hostId: id.optional(), pool: pool.optional(), device: device.optional(), threadId: id.optional(), requestId: id.optional(), leaseId: id.optional(), port: time.optional(), readings: readings.omit({ passed: true }).optional(), reason: z.string().optional(), manual: z.boolean().optional(),
    placement: placement.optional(), placeReason: placeReason.optional(), preferHost: id.optional(), avoidable: z.literal(true).optional(), useId: id.optional(), retryOf: id.optional(), estMs: time.optional(), short: z.literal(true).optional(), clock: clockRecord.optional(), job: z.string().max(200).optional(), preferFree: time.optional() });
export const stateSchema: z.ZodType<State> = z.object({ version: z.literal(1), nextId: time.positive(), nextAuditSeq: time.positive(),
  hosts: z.record(id, z.object({ dockerHealth: dockerHealthSchema.optional(), lastDockerLeaseGrant: time.optional(), diskAt: time.optional(), diskFreeBytes: time.optional(), diskHold: z.object({ since: time, freeBytes: time, at: time, okSamples: time }).optional(), watch: z.object({ lastEndAt: time.nullable(), settings: z.string(), heavyEndAt: z.record(id, time), subjects: z.record(z.string().min(1), z.object({ threadIds: z.array(id), ancestorThreadIds: z.array(id).optional(), intervals: z.array(z.object({ startAt: time, endAt: time, cores: z.number().nonnegative() })), episode: z.boolean(), lastAlertAt: time.nullable(), seenAt: time })) }).optional(), gate: z.object({ latest: readings.nullable(), streak: time, awayStreak: time.default(0), lastCountedAt: time.nullable() }), devices: z.array(z.object({ name: device, capacity: time })).optional(), clockHold: z.object({ useId: id, leaseId: id, threadId: id, token: clockToken, state: z.enum(["probing", "stepping", "unconfirmed"]), since: time, profile: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(), machineId: z.string().regex(/^[0-9a-f]{32}$/).optional() }).strict().optional() })),
  requests: z.array(request), leases: z.array(lease), ports: z.array(z.object({ hostId: id, threadId: id, port: time.min(1).max(65535), createdAt: time })),
  audit: z.array(auditEvent), placeOutbox: z.array(auditEvent).optional(), lastDigestAt: time.optional(),
});
