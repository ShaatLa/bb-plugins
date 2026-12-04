import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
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

async function command(file: string, args: string[], signal: AbortSignal, timeout = 2000, maxBuffer = 1024 * 1024) {
  try {
    return (await runFile(file, args, { timeout, maxBuffer, signal, encoding: "utf8" })).stdout;
  } catch {
    return null;
  }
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
}

export function parseFileTable(output: string | null): FileTable | null {
  const match = output?.trim().match(/^(\d+)\s+(\d+)$/);
  if (!match) return null;
  const used = Number(match[1]), limit = Number(match[2]);
  return Number.isSafeInteger(used) && Number.isSafeInteger(limit) && limit > 0 ? { used, limit } : null;
}

const containerRecord = z.tuple([
  z.string().regex(/^[0-9a-f]{64}$/), z.string(), z.string(),
  z.string(), z.string(),
]);

function socketKind(socket: string) {
  const home = homedir();
  if (socket === join(home, ".docker/run/docker.sock")) return "desktop";
  const colimaPrefix = join(home, ".colima") + "/";
  if (socket.startsWith(colimaPrefix) && /^[A-Za-z0-9_-]+\/docker\.sock$/.test(socket.slice(colimaPrefix.length))) return "colima";
}

async function containers(socket: string, prefix: string, now: number, signal: AbortSignal): Promise<TestContainer[] | null> {
  if (!prefix) return [];
  if (!socketKind(socket) || !(await lstat(socket).catch(() => null))?.isSocket()) return null;
  const args = ["--host", `unix://${socket}`, "container"];
  const list = await command("docker", [...args, "ls", "--all", "--no-trunc", "--filter", `name=${prefix}`, "--format", "{{.ID}}"], signal);
  if (list === null) return null;
  const ids = list.trim().split("\n").filter(Boolean);
  if (!ids.length) return [];
  if (ids.length > 200 || ids.some(id => !/^[0-9a-f]{64}$/.test(id))) return null;
  const template = '[{{json .Id}},{{json .Name}},{{json .Created}},{{json (index .Config.Labels "bb.slots.lease")}},{{json (index .Config.Labels "bb.slots.use")}}]';
  const inspect = await command("docker", [...args, "inspect", "--format", template, ...ids], signal);
  if (!inspect || inspect.trim().split("\n").length !== ids.length) return null;
  const old: TestContainer[] = [];
  for (const line of inspect.trim().split("\n")) {
    let record: unknown;
    try { record = JSON.parse(line); } catch { return null; }
    const parsed = containerRecord.safeParse(record);
    if (!parsed.success) return null;
    const [id, name, created, lease, use] = parsed.data;
    const age = now - Date.parse(created);
    if (!Number.isFinite(age)) return null;
    if (name.slice(1).startsWith(prefix) && age >= STALE_AGE) old.push({ id, slot: use || lease || null });
  }
  return old;
}

export async function dockerSample(socket: string, prefix: string, now: number, signal: AbortSignal): Promise<DockerSample> {
  if (process.platform !== "darwin") return { files: null, containers: null };
  const [files, old] = await Promise.all([
    command("/usr/sbin/sysctl", ["-n", "kern.num_files", "kern.maxfiles"], signal).then(parseFileTable),
    containers(socket, prefix, now, signal),
  ]);
  return { files, containers: old };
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
): DockerHealth {
  const base: DockerHealth = prior?.mode === mode ? prior : {
    mode, files: null, fileTable: emptyStreak(), stale: emptyStreak(),
    previousUnlabelled: [], previousGrant: null, containers: [], vmDescriptors: null,
    recipients: {}, drained: false, delivery: "pending",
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
