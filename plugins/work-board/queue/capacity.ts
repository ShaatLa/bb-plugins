import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorMessage } from "../shared/errors";

// The only place that decides whether the project's machine has room: running < effectiveLimit on its default source host.

export interface Capacity { state: "free" | "full" | "unknown"; hostId?: string; hostName?: string; running?: number; limit?: number; reason?: string; readAt: string }

export const CAPACITY_CACHE_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const exec = promisify(execFile);

/** The server's bb CLI, found the way Spawn Gate finds it: BB_CLI, its launcher or directory, then an absolute PATH entry. */
async function bbExecutable(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  for (const candidate of [env.BB_CLI, env.BB_CLI_LAUNCHER, env.BB_CLI_DIR ? join(env.BB_CLI_DIR, "bb") : undefined, ...(env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, "bb"))]) {
    if (!candidate || !isAbsolute(candidate)) continue;
    try { await access(candidate, constants.X_OK); if ((await stat(candidate)).isFile()) return candidate; } catch { /* try the next one */ }
  }
  throw new Error("cannot find the bb CLI in the server environment");
}

/** Runs `bb <args>` without a shell and returns its stdout; replaceable so tests can answer with fake CLI output. */
export const bbCli = {
  async run(args: readonly string[]): Promise<string> {
    const cli = await bbExecutable();
    const { stdout } = await exec(cli, [...args], { timeout: READ_TIMEOUT_MS, env: { ...process.env, BB_CLI: cli, PATH: [dirname(cli), process.env.PATH].filter(Boolean).join(delimiter) }, maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  },
};

type Fresh<T> = Map<string, { at: number; value: T }>;
// Two caches: the project's host (project show) and the host's room (limit and count), so projects on one host share one read.
const hostOfProject: Fresh<string> = new Map();
const roomOfHost: Fresh<Capacity> = new Map();
// The automatic path counts more statuses than the reminder, so its room has a cache of its own: the waiting line says what a launch would see.
const autoRoomOfHost: Fresh<Capacity> = new Map();
const reading = new Map<string, Promise<unknown>>();
export const resetCapacityCache = () => { hostOfProject.clear(); roomOfHost.clear(); autoRoomOfHost.clear(); reading.clear(); };
export const invalidateHostCapacity = (hostId?: string) => {
  for (const rooms of [roomOfHost, autoRoomOfHost]) {
    if (hostId) rooms.delete(hostId);
    else rooms.clear();
  }
};

/** Keeps what the latest-started read said: an older one that ends later never overwrites it. */
function keepNewer<T>(fresh: Fresh<T>, key: string, at: number, value: T): void {
  if ((fresh.get(key)?.at ?? -Infinity) <= at) fresh.set(key, { at, value });
}

/** One read per key at a time: concurrent callers wait for the same promise. A result is kept for 60 s only when `keep` says so; a failure is never kept. */
function cached<T>(fresh: Fresh<T>, key: string, nowMs: number, read: () => Promise<T>, keep: (value: T) => boolean): Promise<T> {
  const hit = fresh.get(key);
  if (hit && nowMs - hit.at < CAPACITY_CACHE_MS && nowMs >= hit.at) return Promise.resolve(hit.value);
  const flightKey = `${fresh === hostOfProject ? "project" : fresh === roomOfHost ? "host" : "auto"}:${key}`;
  const flying = reading.get(flightKey) as Promise<T> | undefined;
  if (flying) return flying;
  const promise = read().then((value) => { if (keep(value)) keepNewer(fresh, key, nowMs, value); return value; }).finally(() => reading.delete(flightKey));
  reading.set(flightKey, promise);
  return promise;
}

const json = (text: string, what: string): Record<string, unknown> => {
  try { const value = JSON.parse(text) as unknown; if (value && typeof value === "object") return value as Record<string, unknown>; } catch { /* reported below */ }
  throw new Error(`${what} did not answer with JSON`);
};

async function readHostOf(bbProjectId: string): Promise<string> {
  const sources = json(await bbCli.run(["project", "show", bbProjectId, "--json"]), "bb project show").sources;
  const hostId = (Array.isArray(sources) ? (sources as { isDefault?: boolean; hostId?: string }[]) : []).find((source) => source.isDefault)?.hostId;
  if (!hostId) throw new Error("the bb project has no default source host");
  return hostId;
}

const countOf = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * A pending thread has no environment until it gets a place, so a count by host would miss it: every pending thread is counted except
 * those shown on another machine. Archived pending threads cannot start; counting them would hold room forever.
 */
async function countPending(hostId: string, knownHosts: (string | undefined)[]): Promise<number | null> {
  const answer = json(await bbCli.run(["thread", "count", "--status", "pending", "--include-hidden", "--by", "host", "--json"]), "bb thread count");
  let count = countOf(answer.total);
  if (count === null || !Array.isArray(answer.groups)) return null;
  for (const group of answer.groups as { key?: string; count?: unknown }[]) {
    if (group.key === hostId || !knownHosts.includes(group.key)) continue;
    const elsewhere = countOf(group.count);
    if (elsewhere === null) return null;
    count -= elsewhere;
  }
  return count;
}

async function readRoom(hostId: string, now: string, automatic = false): Promise<Capacity> {
  try {
    const hosts = json(await bbCli.run(["concurrency-limit", "status", "--json"]), "bb concurrency-limit status").hosts;
    const host = (Array.isArray(hosts) ? (hosts as { id?: string; name?: string; effectiveLimit?: unknown }[]) : []).find((entry) => entry.id === hostId);
    const limit = host?.effectiveLimit;
    const hostName = host?.name ?? hostId;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) return { state: "unknown", hostId, hostName, reason: `no concurrency limit is known for ${hostName}`, readAt: now };
    // Read in lifecycle order: a pending -> starting -> active -> stopping transition can
    // be counted twice, but cannot slip between consecutive status reads.
    let running = 0;
    for (const status of automatic ? ["pending", "starting", "active", "stopping"] : ["active"]) {
      const count = automatic && status === "pending"
        ? await countPending(hostId, (hosts as { id?: string }[]).map((entry) => entry.id))
        : countOf(json(await bbCli.run(["thread", "count", "--status", status, "--host", hostId, ...(automatic ? ["--include-hidden", "--include-archived"] : []), "--json"]), "bb thread count").total);
      if (count === null) return { state: "unknown", hostId, hostName, limit, reason: `the active thread count of ${hostName} is unreadable`, readAt: now };
      running += count;
    }
    // The automatic path counts queued starts conservatively until the host admits them.
    return { state: running < limit ? "free" : "full", hostId, hostName, running, limit, readAt: now };
  } catch (error) {
    return { state: "unknown", hostId, reason: errorMessage(error), readAt: now };
  }
}

/**
 * Whether the machine of the project's bb project has room for one more active thread: its default source host, the effective
 * limit of that host and its active thread count. The project's host and the host's room are each cached for 60 seconds and
 * read once at a time; an unknown answer is never cached.
 */
export async function hostCapacity(bb: BbPluginApi, projectId: string, nowMs = Date.now()): Promise<Capacity> {
  const now = new Date(nowMs).toISOString();
  const bbProjectId = bb.storage.database().prepare<[string], { id: string | null }>("SELECT linked_bb_project_id AS id FROM projects WHERE id=?").get(projectId)?.id;
  if (!bbProjectId) return { state: "unknown", reason: "the project is not linked to a bb project", readAt: now };
  let hostId: string;
  try { hostId = await cached(hostOfProject, bbProjectId, nowMs, () => readHostOf(bbProjectId), () => true); } catch (error) { return { state: "unknown", reason: errorMessage(error), readAt: now }; }
  return hostCapacityForHost(hostId, nowMs);
}

export async function readDefaultSourceHostId(bbProjectId: string, nowMs = Date.now(), fresh = false): Promise<string> {
  if (!fresh) return cached(hostOfProject, bbProjectId, nowMs, () => readHostOf(bbProjectId), () => true);
  const hostId = await readHostOf(bbProjectId);
  hostOfProject.set(bbProjectId, { at: nowMs, value: hostId });
  return hostId;
}

function hostCapacityForHost(hostId: string, nowMs = Date.now()): Promise<Capacity> {
  const now = new Date(nowMs).toISOString();
  return cached(roomOfHost, hostId, nowMs, () => readRoom(hostId, now), (value) => value.state !== "unknown");
}

/** The automatic path's count, cached for what only shows it (the waiting line). */
export function autoHostCapacityForHost(hostId: string, nowMs = Date.now()): Promise<Capacity> {
  const now = new Date(nowMs).toISOString();
  return cached(autoRoomOfHost, hostId, nowMs, () => readRoom(hostId, now, true), (value) => value.state !== "unknown");
}

/** Reads fresh conservative capacity for an automatic start without caching it as a legacy reminder count. */
export async function readFreshHostCapacity(options: { bbProjectId: string; hostId?: string; nowMs?: number }): Promise<Capacity> {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  let hostId = options.hostId;
  if (!hostId) {
    try { hostId = await readDefaultSourceHostId(options.bbProjectId, nowMs, true); } catch (error) { return { state: "unknown", reason: errorMessage(error), readAt: now }; }
  }
  const capacity = await readRoom(hostId, now, true);
  roomOfHost.delete(hostId);
  if (capacity.state !== "unknown") keepNewer(autoRoomOfHost, hostId, nowMs, capacity);
  return capacity;
}

export const room = (capacity: Capacity) => `${capacity.running} of ${capacity.limit} active`;
