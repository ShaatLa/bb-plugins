import { isAbsolute } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isBuilderBranch } from "./branch";
import { isRelativeProcessPath } from "./config-fields";
import type { SourceResult } from "./rules-core";
import type { RulesSource } from "./rules-source";

export type ProcessSource = { clonePath: string; branch: string; commit: string; cardAdmissionRequired?: boolean };

export class ProcessSourceError extends Error {
  constructor(readonly state: string, message: string, readonly clonePath?: string | null, readonly branch?: string | null) {
    super(message);
  }
}
export type ResolveProcessSource = (projectId: string, options?: { signal?: AbortSignal; sync?: boolean }) => Promise<ProcessSource | null>;

export function isProcessPath(path: string) {
  return isRelativeProcessPath(path, isAbsolute);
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

/** The launch source of a project with an own rules source; null for every other project. */
export function createProcessSourceResolver(bb: BbPluginApi, own: Pick<RulesSource, "enabled" | "get">): ResolveProcessSource {
  const last = new Map<string, string>();
  const log = (projectId: string, message: string, refusal = false) => {
    if (last.get(projectId) === message) return;
    last.set(projectId, message);
    const line = `Launch source for ${projectId}: ${message}`;
    if (refusal) bb.log.warn(line);
    else bb.log.info(line);
  };
  const refuse = (projectId: string, state: string, message: string, source?: SourceResult): never => {
    log(projectId, `refused (${state})`, true);
    throw new ProcessSourceError(state, message, source?.clonePath, source?.branch);
  };
  return async (projectId, { signal, sync = false } = {}) => {
    if (!own.enabled(projectId)) return null;
    // Leave room for the 50-second sync budget and Git process cleanup.
    const deadline = AbortSignal.timeout(sync ? 60_000 : 12_000);
    const probe = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let source: SourceResult;
    try {
      source = await within(own.get({ projectId, allowRecent: true, ...(sync ? { sync } : {}) }), probe);
    } catch {
      signal?.throwIfAborted();
      return refuse(projectId, "unavailable", "Spawn Gate launch source did not answer. Check the configured process checkout, then retry.");
    }
    if (source.state !== "fresh") {
      const readFailed = source.state === "unreachable" && source.reason?.startsWith("git ls-remote origin failed:");
      const reason = source.reason ?? "check the process clone";
      return refuse(projectId, source.state, readFailed
        ? `GitHub did not answer successfully: ${reason}. Retry.`
        : `Spawn Gate launch source is ${source.state}: ${reason}. Restore the configured process checkout and retry.`, source);
    }
    if (!source.clonePath || !isAbsolute(source.clonePath) ||
      !source.branch || !isBuilderBranch(source.branch) || !source.head || source.head !== source.originHead) {
      return refuse(projectId, "invalid_source", "Spawn Gate returned an incomplete or unverified launch source. Check the configured process checkout, then retry.", source);
    }
    log(projectId, `${source.clonePath} @ ${source.branch} ${source.head}`);
    return { clonePath: source.clonePath, branch: source.branch, commit: source.head };
  };
}
