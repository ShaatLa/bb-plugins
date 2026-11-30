import { useState } from "react";
import type { PlanRecap } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { recapText } from "../../shared/plan-recap.js";
import { useTasksRpc } from "../../shell/data.js";
import { formatRelativeTime } from "../activity/time.js";
import { PERSON_AUTHOR } from "./data.js";
import { Button } from "@/components/ui/button";

/** The three states of the owner's confirmation; `Changed since the confirmation` covers an edited recap and a scope change after it. */
export function recapStateLabel(recap: PlanRecap): string {
  if (recap.confirmed) return `Confirmed by ${recap.confirmedBy} · ${recap.confirmedAt ? formatRelativeTime(recap.confirmedAt, Date.now()) : ""}`;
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
  return (
    <section aria-label="Recap" data-testid="recap-block" className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Recap</h3>
        <span role="status" data-testid="recap-state" className="text-xs text-muted-foreground">{recapStateLabel(recap)}</span>
        <Button type="button" size="sm" className="ml-auto h-7 px-2.5 text-xs" disabled={busy || recap.confirmed || readOnly || text === null} onClick={() => void confirm()}>Confirm recap</Button>
      </div>
      {recap.requested ? <p className="text-xs">The agent is waiting for you: confirm the recap.</p> : null}
      {text ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p> : null}
      {message ? <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>{message.text}</p> : null}
    </section>
  );
}
