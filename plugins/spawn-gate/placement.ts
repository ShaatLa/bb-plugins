import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";
import type { Build } from "./start";

type Sdk = BbPluginApi["sdk"];
type Host = Awaited<ReturnType<Sdk["hosts"]["list"]>>[number];
type Project = Awaited<ReturnType<Sdk["projects"]["get"]>>;

export async function resolveMachine(sdk: Sdk, target: string, signal: AbortSignal) {
  const hosts = await sdk.hosts.list({ signal });
  const names = hosts.filter(host => host.name === target);
  const host = hosts.find(host => host.id === target) ?? (names.length === 1 ? names[0] : undefined);
  if (!host && names.length > 1) throw new StartRefusal("invalid_machine", `Machine "${target}" is ambiguous. Use its host ID from bb machine list.`);
  if (!host) throw new StartRefusal("invalid_machine", `Machine "${target}" was not found. Choose an enrolled machine from bb machine list.`);
  if (host.status !== "connected" || host.lifecycle.phase !== "active") {
    throw new StartRefusal("machine_unavailable", `Machine "${host.name}" is unavailable. Reconnect it or select a connected machine.`);
  }
  return host;
}

const slotsStatus = z.object({
  ok: z.literal(true),
  data: z.object({
    localHostId: z.string(),
    leaseHosts: z.record(z.string(), z.object({ pools: z.array(z.string()) })).optional(),
  }),
});

export async function requireHeavySlots(sdk: Sdk, host: Host, signal: AbortSignal) {
  const status = await sdk.plugins.callRpc({ pluginId: "slots", method: "status", input: {}, outputSchema: slotsStatus, signal })
    .catch(() => null);
  const data = status?.data;
  const message = `Heavy Slots leases are unavailable on "${host.name}". Configure heavy leases there or choose a machine that supports them.`;
  if (!data || (!data.leaseHosts && data.localHostId !== host.id)) {
    throw new StartRefusal("slots_status_unavailable", message);
  }
  if (data.leaseHosts && !data.leaseHosts[host.id]?.pools.includes("heavy")) {
    throw new StartRefusal("heavy_slots_unsupported", message);
  }
}

export async function placeOnMachine(sdk: Sdk, host: Host, project: Project, spawn: Build["spawn"], signal: AbortSignal) {
  const { id: hostId, name } = host;
  const target = spawn.environment;
  const source = project.sources.find(item => item.hostId === hostId);
  const sourcePath = () => {
    if (!source) {
      throw new StartRefusal("invalid_placement", `Project has no source checkout on "${name}". Add a project source there or have the builder reuse a ready environment on that machine.`);
    }
    return source.path;
  };
  let path: string | undefined;
  if (target?.type === "reuse") {
    const existing = await sdk.environments.get({ environmentId: target.environmentId, signal }).catch(() => null);
    if (!existing || existing.hostId !== hostId || existing.projectId !== project.id ||
      existing.status !== "ready" || !existing.path) {
      throw new StartRefusal("invalid_placement", `Use a ready environment in this project on "${name}", or ask the builder for a new workspace there.`);
    }
    path = existing.path;
  } else if (target?.type === "host") {
    if (target.hostId && target.hostId !== hostId) {
      throw new StartRefusal("invalid_placement", `The builder selected a different host. Choose its host or ask the builder for a workspace on "${name}".`);
    }
    if (target.workspace.type === "managed-worktree") path = sourcePath();
    if (target.workspace.type === "unmanaged") path = target.workspace.path;
    target.hostId = hostId;
  } else if (project.kind === "personal") {
    spawn.environment = { type: "host", hostId, workspace: { type: "personal" } };
  } else {
    path = sourcePath();
    spawn.environment = { type: "host", hostId, workspace: { type: "unmanaged", path } };
  }
  if (path) {
    await sdk.files.list({ hostId, path, limit: 1, signal }).catch(() => {
      throw new StartRefusal("invalid_placement", `Workspace directory is unavailable on "${name}". Set up the checkout there or choose an existing workspace on that machine.`);
    });
  }
  if (target?.type === "host" && target.workspace.type === "managed-worktree") {
    const repository = await sdk.projects.branches({ projectId: project.id, hostId, limit: "1", signal }).catch(() => null);
    if (!repository || !("headSha" in repository.checkout) || !repository.checkout.headSha) {
      throw new StartRefusal("invalid_placement", `The project source on "${name}" needs a Git checkout with a commit before bb can create a worktree.`);
    }
  }
}

export async function requireProviderReady(sdk: Sdk, { id: hostId, name }: Host, providerId: string | undefined, signal: AbortSignal,
  silenceAllowed = false) {
  if (!providerId) {
    throw new StartRefusal("invalid_placement", `Set spawn.providerId in the builder so Spawn Gate can verify provider readiness on "${name}".`);
  }
  // For an automatic choice, no answer in time is not a refusal.
  const deadline = silenceAllowed ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : signal;
  const answer = await sdk.system.providerStates({ hostId, signal: deadline })
    .catch(() => silenceAllowed && deadline.aborted ? null : { providers: [] });
  if (!answer) return;
  const { providers } = answer;
  const state = providers.find(provider => provider.providerId === providerId);
  if (state?.status !== "ready") {
    throw new StartRefusal("provider_not_ready", `Provider "${providerId}" is not ready on "${name}" (${state?.status ?? "unavailable"}). Install or sign in to the provider on that machine, or configure pooled credentials if supported.`);
  }
}
