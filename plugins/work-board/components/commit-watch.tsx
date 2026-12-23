import { useTasksQuery } from "../shell/data";
import { BbLink } from "./bb-link";

const LABELS = {
  unchecked: "Not read yet",
  no_runs: "No build yet",
  pending: "Building",
  passed: "Passed",
  failed: "Failed",
  indeterminate: "Unknown",
} as const;
const STOPPED = { closed: "card closed", archived: "card archived", moved: "card moved", expired: "7 days passed" } as const;

/** The commit a card waits to be built; nothing when it waits for none. */
export function CommitWatchSection({ taskId }: { taskId: string }) {
  const query = useTasksQuery(
    async (rpc) => await rpc.call("getCommitWatch", { taskId }),
    ["tasks:changed", "prs:changed"],
    [taskId],
    { relevantTaskIds: [taskId] },
  );
  const watch = query.data?.watch;
  if (!watch) return null;
  const detail = watch.failed.length ? `Failed: ${watch.failed.join(", ")}` : watch.waiting.length ? `Waiting for ${watch.waiting.join(", ")}` : watch.reason;
  return (
    <section aria-label="Watched commit" className="mt-4 min-w-0 space-y-1 border-t border-border-hairline pt-3">
      <h3 className="text-xs font-semibold text-muted-foreground">Commit build</h3>
      <div className="flex flex-wrap items-center gap-x-2 text-xs">
        <BbLink href={watch.url} className="font-mono underline">{watch.sha.slice(0, 7)}</BbLink>
        <span className="text-muted-foreground">{watch.repository}</span>
        <span className={watch.state === "failed" ? "text-destructive" : undefined}>{LABELS[watch.state]}</span>
        {watch.stopped ? <span className="text-muted-foreground">Not watched: {STOPPED[watch.stopped]}</span> : null}
      </div>
      {detail ? <p className="break-words text-xs text-muted-foreground">{detail}</p> : null}
    </section>
  );
}
