import { useState } from "react";
import type { PlanRecap } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksRpc } from "../../shell/data.js";
import { formatRelativeTime } from "../activity/time.js";
import { PERSON_AUTHOR } from "./data.js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** The three states of the owner's acknowledgement; `Changed since you read it` covers a Recap that was set again after he read an earlier one. */
export function recapStateLabel(recap: PlanRecap): string {
  if (recap.acknowledged) return `Read by ${recap.acknowledgedBy} · ${recap.acknowledgedAt ? formatRelativeTime(recap.acknowledgedAt, Date.now()) : ""}`;
  return recap.acknowledgedAt ? "Changed since you read it" : "Not read yet";
}

/**
 * The Recap of the plan in a highlighted block, with the owner's Acknowledge button. The Plan card and the Plan tab render the same block
 * from the same head, so they always agree. Shown only for a plan that has a Recap, in a project with strict planning. The text comes with
 * the head, so the button is never offered before the owner can read what he acknowledges.
 */
export function RecapBlock({ taskId, recap, onStale, readOnly = false }: { taskId: string; recap: PlanRecap | null | undefined; /** Reloads the plan head: the Recap changed after it was loaded. */ onStale: () => void; readOnly?: boolean }) {
  const rpc = useTasksRpc();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  // An acknowledged Recap folds to one line; a click opens it to read again. View state only, nothing is stored.
  const [open, setOpen] = useState(false);
  // The revision the owner tried to acknowledge when it turned out to be stale; the note shows once the reloaded head carries a newer one.
  const [staleFrom, setStaleFrom] = useState<number | null>(null);
  if (!recap || !recap.body) return null;
  const acknowledge = async () => {
    setBusy(true);
    setMessage(null);
    setStaleFrom(null);
    try {
      const result = await rpc.call("acknowledgePlanRecap", { taskId, revision: recap.revision, author: PERSON_AUTHOR });
      if (!result.ok && result.error.code === "stale_recap") {
        setStaleFrom(recap.revision);
        onStale();
      } else if (!result.ok) setMessage({ tone: "error", text: result.error.message });
    } catch (error) {
      setMessage({ tone: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  const stale = staleFrom !== null && recap.revision !== staleFrom ? <p role="status" className="text-xs text-muted-foreground">{`The Recap changed; showing revision r${recap.revision}`}</p> : null;
  if (recap.acknowledged)
    return (
      <section aria-label="Recap" data-testid="recap-block" className="rounded-md border border-border bg-muted/30 text-sm">
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen((value) => !value)}>
          <Icon name="ChevronRight" aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} />
          <h3 className="text-sm font-medium">Recap</h3>
          <span role="status" data-testid="recap-state" className="min-w-0 truncate text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
          <span data-testid="recap-badge" className="ml-auto inline-flex shrink-0 items-center rounded-full border border-success/40 px-2 py-0.5 text-xs font-medium text-success">Acknowledged</span>
        </button>
        {/* Rows from 0fr to 1fr animate the height; reduced motion switches at once. */}
        <div data-testid="recap-body" aria-hidden={!open} className="grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none" style={{ gridTemplateRows: open ? "1fr" : "0fr" }}>
          <div className="min-h-0 overflow-hidden">
            <p className="whitespace-pre-wrap px-3 pb-3 [overflow-wrap:anywhere]">{recap.body}</p>
          </div>
        </div>
        {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "px-3 pb-2 text-xs text-destructive" : "px-3 pb-2 text-xs text-muted-foreground"}>{message.text}</p> : null}
        {stale}
      </section>
    );
  return (
    <section aria-label="Recap" data-testid="recap-block" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Recap</h3>
        <span role="status" data-testid="recap-state" className="text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
        <Button type="button" size="sm" className="ml-auto h-7 px-2.5 text-xs" disabled={busy || readOnly} onClick={() => void acknowledge()}>Acknowledge</Button>
      </div>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{recap.body}</p>
      <p className="text-xs text-muted-foreground">For your information: work does not wait for you. If you disagree, write a comment or a plan note.</p>
      {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{message.text}</p> : null}
      {stale}
    </section>
  );
}
