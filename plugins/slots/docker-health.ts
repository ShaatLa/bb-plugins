import { execFile } from "node:child_process";
import { access, constants, lstat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

export const dockerHealthModes = ["off", "observe", "hold"] as const;
export type DockerHealthMode = typeof dockerHealthModes[number];
export const DOCKER_HEALTH_INTERVAL = 60_000;
export const DOCKER_HEALTH_RETRY = 5 * DOCKER_HEALTH_INTERVAL;
export const DOCKER_HEALTH_REMINDER = 30 * DOCKER_HEALTH_INTERVAL;
const STALE_AGE = 24 * 60 * DOCKER_HEALTH_INTERVAL;
const runFile = promisify(execFile);

/** Closed set of reasons a signal is unknown; the first eight come from a probe, the last three are derived when a status is built. */
export const dockerUnknownCodes = ["cli-missing", "socket-missing", "command-failed", "timeout", "unsupported-entry", "unreachable", "unsupported-platform", "invalid-sample", "expired", "disabled", "pending"] as const;
export type DockerUnknownCode = typeof dockerUnknownCodes[number];
type Run = { out: string } | { code: DockerUnknownCode };

async function run(file: string, args: string[], signal: AbortSignal, timeout = 2000, maxBuffer = 1024 * 1024): Promise<Run> {
  try {
    return { out: (await runFile(file, args, { timeout, maxBuffer, signal, encoding: "utf8" })).stdout };
  } catch (error) {
    const failure = error as { code?: unknown; killed?: boolean; name?: string };
    return { code: failure.code === "ENOENT" ? "cli-missing" : (failure.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") || failure.name === "AbortError" || signal.aborted ? "timeout" : "command-failed" };
  }
}
async function command(file: string, args: string[], signal: AbortSignal, timeout = 2000, maxBuffer = 1024 * 1024) {
  const result = await run(file, args, signal, timeout, maxBuffer);
  return "out" in result ? result.out : null;
}

export interface FileTable {
  used: number;
  limit: number;
}
export interface TestContainer {
  id: string;
  slot: string | null;
}
export interface DockerSample {
  files: FileTable | null;
  containers: TestContainer[] | null;
  /** Why a null signal is null; absent on samples that predate it (read as command-failed). */
  unknown?: { files?: DockerUnknownCode; containers?: DockerUnknownCode };
}

export function parseFileTable(output: string | null): FileTable | null {
  const match = output?.trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) return null;
  const used = Number(match[1]), limit = Number(match[2]);
  return Number.isSafeInteger(used) && Number.isSafeInteger(limit) && limit > 0 ? { used, limit } : null;
}

const containerRecord = z.tuple([
  z.string().regex(/^[0-9a-f]{64}$/), z.string(), z.string(),
  z.string().nullable(), z.string().nullable(),
]);

function socketKind(socket: string) {
  const home = homedir();
  if (socket === join(home, ".docker/run/docker.sock")) return "desktop";
  const colimaPrefix = join(home, ".colima") + "/";
  if (socket.startsWith(colimaPrefix) && /^[A-Za-z0-9_-]+\/docker\.sock$/.test(socket.slice(colimaPrefix.length))) return "colima";
}

/** Fixed absolute Docker CLI locations on a remote macOS host; its daemon's PATH is not trusted. */
export const REMOTE_DOCKER_CLI = ["/opt/homebrew/bin/docker", "/usr/local/bin/docker"] as const;
async function resolveCli(candidates: readonly string[]) {
  for (const candidate of candidates) if (!candidate.startsWith("/") || await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  return null;
}

async function containers(socket: string, prefix: string, now: number, signal: AbortSignal, cliCandidates: readonly string[]): Promise<{ list: TestContainer[] } | { code: DockerUnknownCode }> {
  // No prefix means no inventory was asked for: unknown, never a clean list (so it can neither raise nor clear an incident).
  if (!prefix) return { code: "disabled" };
  if (!socketKind(socket) || !(await lstat(socket).catch(() => null))?.isSocket()) return { code: "socket-missing" };
  const docker = await resolveCli(cliCandidates);
  if (!docker) return { code: "cli-missing" };
  const args = ["--host", `unix://${socket}`, "container"];
  const list = await run(docker, [...args, "ls", "--all", "--no-trunc", "--filter", `name=${prefix}`, "--format", "{{.ID}}"], signal);
  if (!("out" in list)) return list;
  const ids = list.out.trim().split("\n").filter(Boolean);
  if (!ids.length) return { list: [] };
  if (ids.length > 200 || ids.some(id => !/^[0-9a-f]{64}$/.test(id))) return { code: "invalid-sample" };
  const template = '[{{json .Id}},{{json .Name}},{{json .Created}},{{json (index .Config.Labels "bb.slots.lease")}},{{json (index .Config.Labels "bb.slots.use")}}]';
  const inspect = await run(docker, [...args, "inspect", "--format", template, ...ids], signal);
  if (!("out" in inspect)) return inspect;
  return parseInspect(inspect.out, ids.length, prefix, now);
}

/** One JSON line per container; a container without a label reports null, which means no lease/use. */
export function parseInspect(out: string, count: number, prefix: string, now: number): { list: TestContainer[] } | { code: DockerUnknownCode } {
  if (!out || out.trim().split("\n").length !== count) return { code: "invalid-sample" };
  const old: TestContainer[] = [];
  for (const line of out.trim().split("\n")) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { return { code: "invalid-sample" }; }
    const parsed = containerRecord.safeParse(record);
    if (!parsed.success) return { code: "invalid-sample" };
    const [id, name, created, lease, use] = parsed.data;
    const age = now - Date.parse(created);
    if (!Number.isFinite(age)) return { code: "invalid-sample" };
    if (name.slice(1).startsWith(prefix) && age >= STALE_AGE) old.push({ id, slot: use || lease || null });
  }
  return { list: old };
}

/** `cli` lists Docker CLI candidates in order: a bare name resolves through PATH (the BB server), absolute paths must be executable (remote hosts). */
export async function dockerSample(socket: string, prefix: string, now: number, signal: AbortSignal, cli: readonly string[] = ["docker"]): Promise<DockerSample> {
  if (process.platform !== "darwin") return { files: null, containers: null, unknown: { files: "unsupported-platform", containers: "unsupported-platform" } };
  const [table, inventory] = await Promise.all([
    run("/usr/sbin/sysctl", ["-n", "kern.num_files", "kern.maxfiles"], signal),
    containers(socket, prefix, now, signal, cli),
  ]);
  const files = "out" in table ? parseFileTable(table.out) : null;
  return {
    files, containers: "list" in inventory ? inventory.list : null,
    unknown: {
      ...(files ? {} : { files: "out" in table ? "invalid-sample" as const : table.code === "cli-missing" ? "command-failed" as const : table.code }),
      ...("code" in inventory ? { containers: inventory.code } : {}),
    },
  };
}

export async function dockerDesktopDescriptors(socket: string, signal: AbortSignal): Promise<number | null> {
  if (socketKind(socket) !== "desktop" || process.platform !== "darwin") return null;
  const started = Date.now();
  const findVm = async () => {
    const budget = 3000 - (Date.now() - started);
    if (budget <= 0) return null;
    const output = await command("/bin/ps", ["-axo", "uid=,pid=,lstart=,comm="], signal, budget, 4 * 1024 * 1024);
    const mine = String(userInfo().uid);
    const candidates = output?.trim().split("\n").flatMap(line => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/);
      return match && match[1] === mine && match[4].includes("/Docker.app/Contents/") && basename(match[4]) === "com.docker.virtualization"
        ? [{ pid: match[2], start: match[3] }] : [];
    });
    return candidates?.length === 1 ? candidates[0] : null;
  };
  const vm = await findVm();
  const budget = 3000 - (Date.now() - started);
  if (!vm || budget <= 0) return null;
  const output = await command("/usr/sbin/lsof", ["-nP", "-a", "-p", vm.pid, "-Ff"], signal, budget, 4 * 1024 * 1024);
  const after = await findVm();
  return output && after?.pid === vm.pid && after.start === vm.start
    ? output.split("\n").filter(line => /^f\d+$/.test(line)).length : null;
}

const reason = z.enum(["file-table", "stale-container"]);
const unknownCode = z.enum(dockerUnknownCodes);
/** What the latest probe answer said; `*At` is the last time that signal was known. */
export const dockerObservedSchema = z.object({
  at: z.number(),
  received: z.boolean(),
  filesAt: z.number().nullable(), filesUnknown: unknownCode.nullable(),
  containersAt: z.number().nullable(), containersUnknown: unknownCode.nullable(),
  /** Old test containers in the last known inventory; 0 is a clean inventory, null is unknown. */
  staleCount: z.number().nullable(),
});
export type DockerObserved = z.infer<typeof dockerObservedSchema>;
const streak = z.object({ bad: z.number(), good: z.number(), active: z.boolean() });
export const dockerHealthSchema = z.object({
  mode: z.enum(["observe", "hold"]),
  files: z.object({ used: z.number(), limit: z.number() }).nullable(),
  fileTable: streak,
  stale: streak,
  previousUnlabelled: z.array(z.string()),
  previousGrant: z.number().nullable(),
  containers: z.array(z.string()),
  vmDescriptors: z.number().nullable(),
  thresholdWarning: z.string().nullable().optional(),
  /** Why a requested hold runs as observe. */
  note: z.string().nullable().optional(),
  observed: dockerObservedSchema.optional(),
  recipients: z.record(z.string(), z.object({ at: z.number(), drained: z.boolean() })),
  drained: z.boolean(),
  delivery: z.enum(["pending", "notified", "partial", "nobody-notified"]),
});
export type DockerHealth = z.infer<typeof dockerHealthSchema>;
export type DockerHealthReason = z.infer<typeof reason>;

export function dockerHealthReasons(health?: DockerHealth): DockerHealthReason[] {
  return [
    ...(health?.fileTable.active ? ["file-table" as const] : []),
    ...(health?.stale.active ? ["stale-container" as const] : []),
  ];
}

const emptyStreak = () => ({ bad: 0, good: 0, active: false });
function advance(previous: z.infer<typeof streak>, reading: "bad" | "good" | "unknown") {
  const bad = reading === "bad" ? Math.min(2, previous.bad + 1) : 0;
  const good = reading === "good" ? Math.min(2, previous.good + 1) : 0;
  return { bad, good, active: bad === 2 || (previous.active && good !== 2) };
}

export function evaluateDocker(
  prior: DockerHealth | undefined,
  mode: "observe" | "hold",
  sample: DockerSample,
  enter: number,
  recover: number,
  liveSlots: ReadonlySet<string>,
  lastGrant: number,
  idleDuringProbe: boolean,
  now?: number,
): DockerHealth {
  const start: DockerHealth = prior?.mode === mode ? prior : {
    mode, files: null, fileTable: emptyStreak(), stale: emptyStreak(),
    previousUnlabelled: [], previousGrant: null, containers: [], vmDescriptors: null,
    recipients: {}, drained: false, delivery: "pending",
  };
  // A signal not known within two intervals before this sample is expired: its confirmation series (and the unlabelled-container memory) start over, an active incident stays.
  const expired = (at: number | null | undefined) => now !== undefined && at != null && now - at > 2 * DOCKER_HEALTH_INTERVAL;
  const filesExpired = expired(start.observed?.filesAt), inventoryExpired = expired(start.observed?.containersAt);
  const base: DockerHealth = {
    ...start,
    ...(filesExpired ? { fileTable: { ...start.fileTable, bad: 0, good: 0 } } : {}),
    ...(inventoryExpired ? { stale: { ...start.stale, bad: 0, good: 0 }, previousUnlabelled: [], previousGrant: null } : {}),
  };
  const percentage = sample.files ? sample.files.used / sample.files.limit * 100 : null;
  const fileTable = advance(base.fileTable, percentage === null ? "unknown" : percentage >= enter ? "bad" : percentage < recover ? "good" : "unknown");
  const unexplained = sample.containers?.filter(container => !container.slot || !liveSlots.has(container.slot));
  const idle = !liveSlots.size && idleDuringProbe;
  const unlabelled = idle ? unexplained?.filter(container => !container.slot).map(container => container.id) ?? [] : [];
  const previous = new Set(base.previousGrant === lastGrant ? base.previousUnlabelled : []);
  const ids = unexplained?.filter(container => container.slot || previous.has(container.id) && idle).map(container => container.id) ?? [];
  // A repeated idle observation already constitutes the two required samples for an unlabelled container.
  const repeated = ids.some(id => previous.has(id));
  const knownStillPresent = unexplained?.some(container => base.containers.includes(container.id));
  const staleReading = ids.length ? "bad"
    : unexplained && (unexplained.length === 0 || base.stale.active && !knownStillPresent) ? "good" : "unknown";
  const stale = advance(repeated ? { ...base.stale, bad: 1 } : base.stale, staleReading);
  const detected = new Set([...base.containers, ...ids]);
  return {
    ...base, files: sample.files, fileTable, stale,
    previousUnlabelled: unlabelled, previousGrant: idle ? lastGrant : null,
    containers: stale.active
      ? sample.containers ? sample.containers.filter(container => detected.has(container.id)).map(container => container.id) : base.containers
      : [],
    ...(!fileTable.active ? { vmDescriptors: null } : {}),
    ...(!fileTable.active && !stale.active ? { recipients: {}, drained: false, delivery: "pending" as const } : {}),
  };
}

/** Records one probe answer on the evaluated health: per-signal last-known times and unknown codes. */
export function withObservation(health: DockerHealth, prior: DockerHealth | undefined, sample: DockerSample, received: boolean, at: number, note: string | null): DockerHealth {
  const before = prior?.observed;
  const staleCount = sample.containers ? sample.containers.length : null;
  return {
    ...health, note,
    observed: {
      at, received,
      filesAt: sample.files ? at : before?.filesAt ?? null, filesUnknown: sample.files ? null : sample.unknown?.files ?? "command-failed",
      containersAt: sample.containers ? at : before?.containersAt ?? null, containersUnknown: sample.containers ? null : sample.unknown?.containers ?? "command-failed",
      staleCount,
    },
  };
}

export type DockerSignalView<T> = { state: "known"; value: T; at: number } | { state: "unknown"; code: DockerUnknownCode; lastAt: number | null };
/** One machine's Docker health as status shows it; every signal is known and fresh or explicitly unknown. */
export interface DockerHostView {
  hostId: string; remote: boolean;
  /** What the operator configured and what runs now (observe while a requested hold lacks an observer). */
  requested: DockerHealthMode; mode: DockerHealthMode;
  holding: boolean; reasons: DockerHealthReason[];
  files: DockerSignalView<FileTable>; containers: DockerSignalView<number>;
  /** When the latest probe answer was applied; null before the first. */
  checkedAt: number | null;
  /** Why a requested hold runs as observe, or a threshold warning; null when there is none. */
  note: string | null;
  /** How the hold notice went; null unless holding. */
  delivery: DockerHealth["delivery"] | null;
}

export function dockerHostView(hostId: string, remote: boolean, requested: DockerHealthMode, health: DockerHealth | undefined, now: number): DockerHostView {
  const seen = health?.observed;
  const fresh = !!seen && now - seen.at <= 2 * DOCKER_HEALTH_INTERVAL;
  const signal = <T,>(value: T | null, at: number | null | undefined, code: DockerUnknownCode | null | undefined): DockerSignalView<T> => {
    if (requested === "off" || !health) return { state: "unknown", code: requested === "off" ? "disabled" : "pending", lastAt: null };
    if (value !== null && at != null && fresh && at === seen!.at) return { state: "known", value, at };
    return { state: "unknown", code: !seen ? "pending" : !fresh ? "expired" : code ?? "command-failed", lastAt: at ?? null };
  };
  const reasons = dockerHealthReasons(health);
  return {
    hostId, remote, requested, mode: health?.mode ?? "off",
    holding: health?.mode === "hold" && reasons.length > 0, reasons,
    files: signal(health?.files ?? null, seen?.filesAt, seen?.filesUnknown),
    containers: signal(seen?.staleCount ?? null, seen?.containersAt, seen?.containersUnknown),
    checkedAt: seen?.at ?? null, note: [health?.note, health?.thresholdWarning].filter(Boolean).join(" · ") || null,
    delivery: health?.mode === "hold" && reasons.length ? health.delivery : null,
  };
}
