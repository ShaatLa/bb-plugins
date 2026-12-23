import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readGateCapability } from "../active-limit/gate";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { resolveGatePolicy } from "../schedule/policy";
import { startArgsSetting } from "../schedule/service";
import { splitArgs } from "../schedule/when";
import { errorMessage } from "../shared/errors";
import { autoHostCapacityForHost, readDefaultSourceHostId, readFreshHostCapacity, type Capacity } from "./capacity";
import { managerOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const HOST_READ_TIMEOUT_MS = 10_000;

/**
 * Prepares builder arguments for an automatic unassigned lead launch:
 * substitutes `{key}`, strips well-formed `--role VALUE` / `--role=VALUE` and `--card VALUE` / `--card=VALUE`
 * in the option segment before any literal `--`, inserts `--card KEY --role ROLE` (lead, or a planning step), and preserves remaining args and suffix.
 * Rejects malformed selector syntax locally.
 */
export function prepareUnassignedBuilderArgs(db: Database, projectId: string, cardKey: string, role: string = "lead"): { ok: true; args: string[] } | { ok: false; reason: string } {
  let raw: string[];
  try {
    raw = splitArgs(startArgsSetting(db, projectId)).map((arg) => arg.replaceAll("{key}", cardKey));
  } catch (error) {
    return { ok: false, reason: `invalid scheduledStartArgs: ${errorMessage(error)}` };
  }
  const sep = raw.indexOf("--");
  const head = sep >= 0 ? raw.slice(0, sep) : raw;
  const tail = sep >= 0 ? raw.slice(sep) : [];
  const remaining: string[] = [];
  for (let i = 0; i < head.length; i++) {
    const token = head[i]!;
    if (token === "--role" || token === "--card") {
      const next = head[i + 1];
      if (next === undefined || !next.trim() || next.startsWith("-")) {
        return { ok: false, reason: `malformed selector ${token} in scheduledStartArgs` };
      }
      i += 1;
      continue;
    }
    if (token.startsWith("--role=") || token.startsWith("--card=")) {
      const val = token.slice(token.indexOf("=") + 1);
      if (!val.trim() || val.startsWith("-")) {
        return { ok: false, reason: `malformed selector ${token} in scheduledStartArgs` };
      }
      continue;
    }
    remaining.push(token);
  }
  return { ok: true, args: ["--card", cardKey, "--role", role, ...remaining, ...tail] };
}

export type ManagerVerification =
  | { ok: true; manager: string; revision: number }
  | { ok: false; manager: string | null; revision: number; reason: string };

/** Resolves the tracker's current manager directly and verifies its live thread in the linked bb project (no ancestor fallback). */
export async function verifyAutoManager(bb: BbPluginApi, db: Database, projectId: string, bbProjectId: string | null): Promise<ManagerVerification> {
  const manager = managerOf(db, projectId);
  if (!manager) return { ok: false, manager: null, revision: 0, reason: "no project manager is configured" };
  const revision = lifecycleRevision(bb, manager);
  try {
    const thread = await bb.sdk.threads.get({ threadId: manager });
    if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") {
      return { ok: false, manager, revision, reason: `manager ${manager} is archived, deleted or stopping` };
    }
    if (bbProjectId && thread.projectId !== bbProjectId) {
      return { ok: false, manager, revision, reason: `manager ${manager} is not in linked bb project ${bbProjectId}` };
    }
    return { ok: true, manager, revision };
  } catch (error) {
    const notFound = typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found";
    return {
      ok: false, manager, revision,
      reason: notFound ? `manager ${manager} was not found` : `could not read manager ${manager}: ${errorMessage(error)}`,
    };
  }
}

export type AutoPlacement =
  | { kind: "ready"; bbProjectId: string; hostId: string; hostName: string; capacity: Capacity }
  | { kind: "gate_wait"; reason: string }
  | { kind: "capacity_full"; hostId: string; hostName: string; capacity: Capacity }
  | { kind: "capacity_unknown"; hostId?: string; hostName?: string; reason: string; capacity?: Capacity };

/**
 * Checks Spawn Gate policy, active-card capability, configured `machine` placement (matching Spawn Gate's ID/unique-name rules)
 * or default source host when `machine` is unset, host readiness, and host capacity.
 */
export async function resolveAutoPlacement(bb: BbPluginApi, db: Database, projectId: string, options: { fresh?: boolean; nowMs?: number } = {}): Promise<AutoPlacement> {
  const nowMs = options.nowMs ?? Date.now();
  const bbProjectId = db.prepare<[string], { id: string | null }>("SELECT linked_bb_project_id AS id FROM projects WHERE id=?").get(projectId)?.id;
  if (!bbProjectId) return { kind: "gate_wait", reason: "the project is not linked to a bb project" };
  let policy: Awaited<ReturnType<typeof resolveGatePolicy>>;
  try {
    policy = await resolveGatePolicy(bb, bbProjectId);
  } catch (error) {
    return { kind: "gate_wait", reason: errorMessage(error) };
  }
  if (policy.mode !== "spawn_gate") {
    return { kind: "gate_wait", reason: "Spawn Gate Script or Card mode is required for automatic start" };
  }
  const capability = await readGateCapability(bb);
  if (!capability.ok) return { kind: "gate_wait", reason: capability.reason };

  let hosts: Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>;
  try {
    hosts = await bb.sdk.hosts.list({ signal: AbortSignal.timeout(HOST_READ_TIMEOUT_MS) });
  } catch (error) {
    return { kind: "capacity_unknown", reason: `could not list enrolled hosts: ${errorMessage(error)}` };
  }

  let hostId: string;
  let hostName: string;
  if (policy.machine) {
    const names = hosts.filter((item) => item.name === policy.machine);
    const host = hosts.find((item) => item.id === policy.machine) ?? (names.length === 1 ? names[0] : undefined);
    if (!host && names.length > 1) return { kind: "gate_wait", reason: `machine "${policy.machine}" is ambiguous; configure its host ID` };
    if (!host) return { kind: "gate_wait", reason: `machine "${policy.machine}" was not found among enrolled hosts` };
    if (host.status !== "connected" || host.lifecycle.phase !== "active") {
      return { kind: "capacity_unknown", hostId: host.id, hostName: host.name, reason: `machine "${host.name}" is unavailable` };
    }
    hostId = host.id;
    hostName = host.name;
  } else {
    try {
      hostId = await readDefaultSourceHostId(bbProjectId, nowMs, options.fresh === true);
    } catch (error) {
      return { kind: "capacity_unknown", reason: errorMessage(error) };
    }
    const host = hosts.find((item) => item.id === hostId);
    if (!host || host.status !== "connected" || host.lifecycle.phase !== "active") {
      return { kind: "capacity_unknown", hostId, hostName: host?.name ?? hostId, reason: `machine "${host?.name ?? hostId}" is unavailable` };
    }
    hostName = host.name;
  }

  const capacity = options.fresh
    ? await readFreshHostCapacity({ bbProjectId, hostId, nowMs })
    : await autoHostCapacityForHost(hostId, nowMs);
  if (capacity.state === "full") return { kind: "capacity_full", hostId, hostName, capacity };
  if (capacity.state === "unknown") return { kind: "capacity_unknown", hostId, hostName, reason: capacity.reason ?? "machine capacity unknown", capacity };
  return { kind: "ready", bbProjectId, hostId, hostName, capacity };
}
