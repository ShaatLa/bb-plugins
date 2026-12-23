import type { TaskThread, ThreadHealth } from "./contract.js";
import { ROLE_DEFAULTS } from "./status-roles.js";

export function evaluateThreadHealth(
  taskStatus: string,
  links: readonly TaskThread[],
  /** The project's closed statuses: a closed card has no failed-thread attention (a dead thread on finished work needs none). */
  closedStatuses: readonly string[] = ROLE_DEFAULTS.closedStatuses,
): ThreadHealth {
  const failed = closedStatuses.includes(taskStatus) ? [] : links
    .filter((link) => link.liveStatus === "failed")
    .map((link) => ({ threadId: link.threadId, title: link.title, failedAt: link.updatedAt }));
  return { failed };
}

/** The `threadHealth` object exposed by `show --json` / `list --json`. */
export function threadHealthJson(health: ThreadHealth) {
  return { failed: health.failed.map((entry) => entry.threadId) };
}
