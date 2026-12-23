import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { ACTIVE_CARD_LIMIT_MAX, OVER_LIMIT_ACTOR } from "../shared/active-limit.js";
import { errorMessage } from "../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { useTasksNavigation } from "../shell/routes.js";
import { SettingsCard } from "../views/settings-card.js";
import { LimitInputRow } from "./limit-input-row";

const REASON_TEXT = { lead: "lead", work: "working", reservation: "start reserved", delivery: "start in flight", open_pr: "open PR", turn: "turn starting" } as const;

/** The server's count, holders and the one write the settings page and the top bar share; the write is checked against the revision it was read at. */
function useActiveLimit(projectId: string) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getActiveCardLimit", { projectId }), ["tasks:changed", "projects:changed"], [projectId], { projectId });
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const data = query.data;
  const save = async (limit: number | null): Promise<boolean> => {
    if (!data) return false;
    setBusy(true);
    setMessage(null);
    try {
      const result = await rpc.call("updateActiveCardLimit", { projectId, limit, expectedRevision: data.revision });
      if (result.status !== "saved") setMessage(result.message ?? "Not saved");
      await query.refresh();
      return result.status === "saved";
    } catch (error) {
      setMessage(errorMessage(error));
      return false;
    } finally { setBusy(false); }
  };
  return { query, data, save, busy, message, setMessage, rpc };
}

type Data = NonNullable<ReturnType<typeof useActiveLimit>["data"]>;

function LimitEditor({ data, busy, save, label = "Active card limit" }: { data: Data; busy: boolean; save: (limit: number | null) => Promise<boolean>; label?: string }) {
  return <LimitInputRow key={data.revision} value={data.limit} busy={busy} save={save} label={label}
    hint="Leave empty to turn off the limit." placeholder="Off" max={ACTIVE_CARD_LIMIT_MAX} />;
}

function Holders({ data, onOpenCard }: { data: Data; onOpenCard?: (key: string) => void }) {
  if (!data.holders.length) return <p className="text-xs text-muted-foreground">No card holds a slot.</p>;
  const row = "flex flex-wrap items-center justify-between gap-x-2 px-2 py-1";
  return (
    <ul aria-label="Cards holding a slot" className="divide-y divide-border rounded-md border border-border text-xs">
      {data.holders.map((holder) => {
        const content = <>
          <span className="min-w-0 flex-1 basis-0"><span className="block truncate"><span className="font-medium">{holder.key}</span> <span className="text-muted-foreground">{holder.title}</span></span>
            <span className="block text-muted-foreground" title={holder.origin?.cause}>{holder.origin ? `Slot taken: ${holder.origin.path}, ${new Date(holder.origin.at).toLocaleString()}` : "Path unknown"}</span></span>
          <span className="shrink-0 text-muted-foreground">{holder.reasons.map((reason) => REASON_TEXT[reason]).join(", ")}</span>
          {/* History, on a row of its own: a long line beside the reasons would push the card's key and title out of the popover and the drawer. */}
          {holder.overLimitAssignedAt ? <span data-testid="over-limit-assignment" className="basis-full break-words pb-0.5 text-muted-foreground" title="A role was assigned to this card above the limit. This is history; it does not keep the slot.">Latest over-limit assignment by {OVER_LIMIT_ACTOR}: {new Date(holder.overLimitAssignedAt).toLocaleString()}</span> : null}
        </>;
        return <li key={holder.taskId}>
          {onOpenCard ? <button type="button" className={cn(row, "w-full cursor-pointer text-left hover:bg-state-hover focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring")} onClick={() => onOpenCard(holder.key)}>{content}</button>
            : <div className={row}>{content}</div>}
        </li>;
      })}
    </ul>
  );
}

function Unresolved({ data }: { data: Data }) {
  return <>{data.unresolved?.map(item => <p key={item.taskId} className="text-xs text-muted-foreground">{item.key} · {item.threadId}: {item.reason}. {item.recovery}</p>)}</>;
}

const summary = (data: Data) => `${data.count}${data.limit === null ? "" : ` of ${data.limit}`} active`;

/** The top bar's section for a project: how many cards hold a slot, who they are, and the limit itself. */
export function ActiveLimitMenu({ projectId, labelClassName }: { projectId: string; labelClassName?: string }) {
  const { data, save, busy, message } = useActiveLimit(projectId);
  const navigation = useTasksNavigation();
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const pending = data.pending ? ` (${data.pending} starting)` : "";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span className="ml-2 flex shrink-0 items-center gap-1.5">
        <span className={cn("whitespace-nowrap text-xs text-muted-foreground", labelClassName)}>Active cards</span>
        <PopoverTrigger asChild>
          <Button type="button" size="sm" variant="outline" aria-label={`Active cards: ${summary(data)}${pending}`}
            className={cn("h-6 min-w-11 gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-normal shadow-none", data.overLimit && "border-warning text-warning hover:text-warning")}>
            <span data-state={data.overLimit ? "warning" : undefined}>{data.count}{data.limit === null ? "" : ` of ${data.limit}`}{pending}</span>
            <Icon name="ChevronDown" className={cn("size-3 shrink-0", !data.overLimit && "text-muted-foreground")} />
          </Button>
        </PopoverTrigger>
      </span>
      <PopoverContent align="start" className="w-96 space-y-2 p-3 text-xs">
        <p className="text-sm font-medium">Active cards</p>
        <p className="text-muted-foreground">{summary(data)}{data.limit === null ? ": no limit is set." : data.overLimit ? ": above the limit, nothing is stopped; new starts wait." : "."}{data.verified ? "" : " The host could not be read for some cards, or could not show which card a running session works on; the count is unverified and may be short, so a new slot is not proof that one is free."}</p>
        <Holders data={data} onOpenCard={(taskKey) => {
          setOpen(false);
          navigation.go({ kind: "task", taskKey });
        }} />
        <Unresolved data={data} />
        <LimitEditor data={data} busy={busy} save={save} />
        {data.limit !== null && !data.enablement.allowed ? <p className="text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
        {message ? <p role="alert" className="text-destructive">{message}</p> : null}
      </PopoverContent>
    </Popover>
  );
}

/** The project settings section: the same limit, the cards holding slots, and the latest admission decisions. */
export function ActiveLimitSettings({ projectId }: { projectId: string }) {
  const { data, save, busy, message, query, rpc } = useActiveLimit(projectId);
  const [reason, setReason] = useState("");
  const [reconcileNote, setReconcileNote] = useState<string | null>(null);
  /** The owner's request, with its reason, that Spawn Gate settle one launch from its own evidence. Nothing is released from here. */
  const reconcile = async (taskId: string, reservationId: string) => {
    setReconcileNote(null);
    try {
      const answer = await rpc.call("requestGateReconciliation", { projectId, taskId, reservationId, reason });
      setReconcileNote(answer.message);
      await query.refresh();
    } catch (error) { setReconcileNote(errorMessage(error)); }
  };
  return (
    <SettingsCard title="Active cards" description="Cap how many cards hold a slot at once."
      details={<p>A card holds a slot while it has an available current lead (even idle in Planning, In Review or In Testing), a working session, a start in flight, or a paused state with an open delivery PR. Epics, closed cards and cards that only wait on you hold none. A new start, attach or promotion that needs a slot is refused at the limit; the start queue starts or reminds when one frees. Lowering the limit never stops anything. The machine's thread capacity is a separate limit.</p>}>
      {!data ? <p className="text-xs text-muted-foreground">{query.error ?? "Loading…"}</p> : (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">{summary(data)}{data.overLimit ? " — above the limit" : ""}</p>
          <LimitEditor data={data} busy={busy} save={save} label="Project active card limit" />
          {data.limit !== null && !data.enablement.allowed ? <p className="text-xs text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
          {message ? <p role="alert" className="text-xs text-destructive">{message}</p> : null}
          <Holders data={data} />
          <Unresolved data={data} />
          {data.holders.filter((holder) => holder.reservation === "unknown" && holder.reservationId).map((holder) => (
            <div key={holder.taskId} className="flex items-center justify-between gap-2 text-xs">
              <span>{holder.key}: a launch has an unknown outcome and keeps its slot.</span>
              <Button size="sm" variant="outline" className="h-6" onClick={() => void rpc.call("releaseActiveCardReservation", { projectId, taskId: holder.taskId, reservationId: holder.reservationId! }).then(() => query.refresh())}>Release {holder.key}</Button>
            </div>
          ))}
          {data.holders.filter((holder) => holder.reasons.includes("turn") && holder.turnClaim).map((holder) => (
            <div key={`turn-${holder.taskId}`} className="flex items-center justify-between gap-2 text-xs">
              <span>{holder.key}: a turn was let through and keeps its slot until the host shows it.</span>
              <Button size="sm" variant="outline" className="h-6" onClick={() => void rpc.call("releaseTurnClaim", { projectId, taskId: holder.taskId, dispatchKey: holder.turnClaim!.dispatchKey, claimedAt: holder.turnClaim!.claimedAt }).then(() => query.refresh())}>Release {holder.key}</Button>
            </div>
          ))}
          {data.gateAttempts.length ? (
            <div className="space-y-1">
              <p className="text-xs font-medium">Spawn Gate launches not yet settled</p>
              <ul aria-label="Unsettled Spawn Gate launches" className="space-y-1 text-xs">
                {data.gateAttempts.map((attempt) => (
                  <li key={attempt.reservationId} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate"><span className="font-medium">{attempt.key}</span> <span className="text-muted-foreground">{attempt.state.replace("_", " ")}{attempt.pendingReason ? `: ${attempt.pendingReason}` : ""}</span></span>
                    <Button size="sm" variant="outline" className="h-6" disabled={!reason.trim()} onClick={() => void reconcile(attempt.taskId, attempt.reservationId)}>Ask Spawn Gate to reconcile</Button>
                  </li>
                ))}
              </ul>
              <Input aria-label="Reconciliation reason" placeholder="Why (recorded in the log)" className="h-7 text-xs" maxLength={300} value={reason} onChange={(event) => setReason(event.target.value)} />
              <p className="text-muted-foreground">The slot stays held until Spawn Gate settles the launch from its own evidence; this request frees nothing by itself.</p>
              {reconcileNote ? <p role="status" className="text-muted-foreground">{reconcileNote}</p> : null}
            </div>
          ) : null}
          {data.audit.length ? (
            <div className="space-y-1">
              <p className="text-xs font-medium">Latest decisions</p>
              <ul aria-label="Admission log" className="space-y-0.5 text-xs text-muted-foreground">
                {data.audit.slice(0, 8).map((entry) => <li key={entry.id}>{entry.at.slice(0, 16).replace("T", " ")} · {entry.outcome}{entry.taskKey ? ` ${entry.taskKey}` : ""} · {entry.path} · {entry.cause}</li>)}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </SettingsCard>
  );
}
