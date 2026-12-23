import type { ThreadHealth } from "../shared/contract.js";
import { formatRelativeTime } from "../views/detail/meta.js";

/** Red marks failed sessions. */
export function ThreadHealthMarkers({ health }: { health: ThreadHealth | undefined }) {
  if (!health?.failed.length) return null;
  const failedTitle = health.failed
    .map((entry) => `Thread ${entry.title} failed${formatRelativeTime(entry.failedAt) ? ` ${formatRelativeTime(entry.failedAt)}` : ""}`)
    .join("; ");
  return <span role="img" title={failedTitle} aria-label={failedTitle} data-thread-health="failed" className="size-2 shrink-0 rounded-full bg-destructive" />;
}
