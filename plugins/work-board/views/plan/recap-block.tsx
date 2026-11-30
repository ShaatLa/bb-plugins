import { useState } from "react";
import type { PlanRecap } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { recapText } from "../../shared/plan-recap.js";
import { useTasksRpc } from "../../shell/data.js";
import { formatRelativeTime } from "../activity/time.js";
import { PERSON_AUTHOR } from "./data.js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** The three states of the owner's confirmation; `Changed since the confirmation` covers an edited recap and a scope change after it. */
export function recapStateLabel(recap: PlanRecap): string {
  if (recap.confirmed) return `${recap.confirmedBy} · ${recap.confirmedAt ? formatRelativeTime(recap.confirmedAt, Date.now()) : ""}`;
  return recap.confirmedAt ? "Changed since the confirmation" : "Not confirmed";
}

/**
 * The Recap section of the plan in a highlighted block, with the owner's Confirm recap button. The Plan card and the Plan tab render the
 * same block from the same head, so they always agree. Shown only for a plan that has a Recap section in a project with strict planning.
 */
export function RecapBlock({ taskId, version, body, recap, readOnly = false }: { taskId: string; version: number; body: string | undefined; recap: PlanRecap | null | undefined; readOnly?: boolean }) {
  const rpc = useTasksRpc();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  // A confirmed recap folds to one line; a click opens it to read again. View state only, nothing is stored.
  const [open, setOpen] = useState(false);
  if (!recap || !recap.present) return null;
  const text = body === undefined ? null : recapText(body);
  const confirm = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await rpc.call("confirmPlanRecap", { taskId, version, author: PERSON_AUTHOR });
      if (!result.ok) setMessage({ tone: "error", text: result.error.message });
      else if (result.delivered === "failed") setMessage({ tone: "error", text: `Confirmed, but ${result.threadId} was not told: tell it yourself that the Recap is confirmed` });
    } catch (error) {
      setMessage({ tone: "error", text: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  if (recap.confirmed)
    return (
      <section aria-label="Recap" data-testid="recap-block" className="rounded-md border border-border bg-muted/30 text-sm">
        <button type="button" aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-2 text-left" onClick={() => setOpen((value) => !value)}>
          <Icon name="ChevronRight" aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none", open && "rotate-90")} />
          <h3 className="text-sm font-medium">Recap</h3>
          <span role="status" data-testid="recap-state" className="min-w-0 truncate text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
          <span data-testid="recap-badge" className="ml-auto inline-flex shrink-0 items-center rounded-full border border-success/40 px-2 py-0.5 text-xs font-medium text-success">Confirmed</span>
        </button>
        {/* Rows from 0fr to 1fr animate the height; reduced motion switches at once. */}
        <div data-testid="recap-body" aria-hidden={!open} className="grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none" style={{ gridTemplateRows: open ? "1fr" : "0fr" }}>
          <div className="min-h-0 overflow-hidden">
            {text ? <p className="whitespace-pre-wrap px-3 pb-3 [overflow-wrap:anywhere]">{text}</p> : null}
          </div>
        </div>
        {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "px-3 pb-2 text-xs text-destructive" : "px-3 pb-2 text-xs text-muted-foreground"}>{message.text}</p> : null}
      </section>
    );
  return (
    <section aria-label="Recap" data-testid="recap-block" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Recap</h3>
        <span role="status" data-testid="recap-state" className="text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
        <Button type="button" size="sm" className="ml-auto h-7 px-2.5 text-xs" disabled={busy || readOnly || text === null} onClick={() => void confirm()}>Confirm recap</Button>
      </div>
      {recap.requested ? <p className="text-xs">The agent is waiting for you: confirm the recap.</p> : null}
      {text ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p> : null}
      {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{message.text}</p> : null}
    </section>
  );
}
