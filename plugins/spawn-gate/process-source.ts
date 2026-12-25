import { isAbsolute } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isBuilderBranch } from "./branch";
import type { RulesSource } from "./rules-source";

const provider = "project-instructions";
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const sourceResult = z.object({
  projectId: z.string(), configured: z.boolean(), enabled: z.boolean(),
  clonePath: z.string().nullable(),
  branch: z.string().nullable(),
  head: sha.nullable(), originHead: sha.nullable(),
  state: z.enum(["not_configured", "disabled", "missing", "wrong_branch", "dirty", "unreachable", "stale", "fresh", "error"]),
  reason: z.string().min(1).max(2000).nullable(),
  fetchedAt: z.number().nullable(),
  synced: z.object({ from: sha, to: sha }).nullable().optional(),
});

export type ProcessSource = { clonePath: string; branch: string; commit: string; cardAdmissionRequired?: boolean };

export class ProcessSourceError extends Error {
  constructor(readonly state: string, message: string, readonly clonePath?: string | null, readonly branch?: string | null) {
    super(message);
  }
}
export type ResolveProcessSource = (projectId: string, options?: { signal?: AbortSignal; sync?: boolean }) => Promise<ProcessSource | null>;

export function isProcessPath(path: string) {
  return path.trim().length > 0 && !isAbsolute(path) && !/[\\\u0000]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git");
}

/** Settles as `work` does, or rejects when `signal` aborts first. */
function within<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** A project with its own source asks Spawn Gate's; every other project asks Project Instructions. */
export function createProcessSourceResolver(bb: BbPluginApi, own?: Pick<RulesSource, "enabled" | "get">): ResolveProcessSource {
  const last = new Map<string, string>();
  const log = (projectId: string, message: string, refusal = false) => {
    if (last.get(projectId) === message) return;
    last.set(projectId, message);
    const line = `Launch source for ${projectId}: ${message}`;
    if (refusal) bb.log.warn(line);
    else bb.log.info(line);
  };
  const refuse = (name: string, projectId: string, state: string, message: string, source?: z.infer<typeof sourceResult>): never => {
    log(projectId, `${name} refused (${state})`, true);
    throw new ProcessSourceError(state, message, source?.clonePath, source?.branch);
  };
  return async (projectId, { signal, sync = false } = {}) => {
    // Leave room for the 50-second sync budget and Git process cleanup.
    const deadline = AbortSignal.timeout(sync ? 60_000 : 12_000);
    const probe = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const isOwn = own?.enabled(projectId) === true;
    const name = isOwn ? "Spawn Gate" : "Project Instructions";
    const input = { projectId, ...(sync ? { sync } : {}) };
    let source: z.infer<typeof sourceResult>;
    try {
      source = isOwn ? await within(own.get(input), probe) : await bb.sdk.plugins.callRpc({
        pluginId: provider, method: "source.get", input, outputSchema: sourceResult, signal: probe,
      });
    } catch {
      signal?.throwIfAborted();
      if (isOwn) return refuse(name, projectId, "unavailable", "Spawn Gate launch source did not answer. Check the configured process checkout, then retry.");
      const inventory = await bb.sdk.plugins.list({ signal: probe }).catch(() => null);
      if (inventory && !inventory.plugins.some(plugin => plugin.id === provider)) {
        log(projectId, "Spawn Gate settings (Project Instructions not installed)");
        return null;
      }
      return refuse(name, projectId, "unavailable", "Project Instructions launch source is unavailable. Check that Project Instructions is running and supports source.get, then retry.");
    }
    if (source.projectId !== projectId) return refuse(name, projectId, "wrong_project", `${name} returned a source for a different project. Check the source.get integration.`);
    if (!source.enabled && (source.state === "not_configured" || source.state === "disabled")) {
      log(projectId, `Spawn Gate settings (Project Instructions ${source.state})`);
      return null;
    }
    if (source.state !== "fresh") {
      const reason = source.reason ?? "check the process clone";
      return refuse(name, projectId, source.state, `${name} launch source is ${source.state}: ${reason}. Restore the configured process checkout and retry.`, source);
    }
    if (!source.enabled || !source.configured || !source.clonePath || !isAbsolute(source.clonePath) ||
      !source.branch || !isBuilderBranch(source.branch) || !source.head || source.head !== source.originHead) {
      return refuse(name, projectId, "invalid_source", `${name} returned an incomplete or unverified launch source. Check the source.get integration.`, source);
    }
    log(projectId, `${name} ${source.clonePath} @ ${source.branch} ${source.head}`);
    return { clonePath: source.clonePath, branch: source.branch, commit: source.head };
  };
}
