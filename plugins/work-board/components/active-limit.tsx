import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { ACTIVE_CARD_LIMIT_MAX } from "../shared/active-limit.js";
import { errorMessage } from "../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { useTasksNavigation } from "../shell/routes.js";
import { SettingsCard, useSaveStatus } from "../views/settings-card.js";

const REASON_TEXT = { lead: "lead", work: "working", reservation: "start reserved", delivery: "start in flight", open_pr: "open PR" } as const;

/** The server's count, holders and the one write the settings page and the top bar share; the write is checked against the revision it was read at. */
function useActiveLimit(projectId: string) {
  const rpc = useTasksRpc();
  const query = useTasksQuery((client) => client.call("getActiveCardLimit", { projectId }), ["tasks:changed", "projects:changed"], [projectId]);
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
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(null);
  // A draft belongs to the revision it was typed against; a newer stored value replaces it.
  const text = draft && draft.revision === data.revision ? draft.text : data.limit === null ? "" : String(data.limit);
  const parsed = text.trim() === "" ? null : Number(text);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= ACTIVE_CARD_LIMIT_MAX);
  const changed = parsed !== data.limit;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input aria-label={label} type="number" inputMode="numeric" min={1} max={ACTIVE_CARD_LIMIT_MAX} placeholder="Off" className="h-7 w-20 text-xs" disabled={busy}
        value={text} onChange={(event) => setDraft({ text: event.target.value, revision: data.revision })} />
      <Button size="sm" className="h-7" disabled={busy || !valid || !changed} onClick={() => void save(parsed).then(() => setDraft(null))}>Save limit</Button>
      <Button size="sm" variant="outline" className="h-7" disabled={busy || data.limit === null} onClick={() => void save(null).then(() => setDraft(null))}>Turn off</Button>
      {!valid ? <span role="alert" className="text-xs text-destructive">Use a whole number from 1 to {ACTIVE_CARD_LIMIT_MAX}, or leave it empty for Off.</span> : null}
    </div>
  );
}

function Holders({ data, onOpenCard }: { data: Data; onOpenCard?: (key: string) => void }) {
  if (!data.holders.length) return <p className="text-xs text-muted-foreground">No card holds a slot.</p>;
  const row = "flex items-center justify-between gap-2 px-2 py-1";
  return (
    <ul aria-label="Cards holding a slot" className="divide-y divide-border rounded-md border border-border text-xs">
      {data.holders.map((holder) => {
        const content = <>
          <span className="min-w-0 truncate"><span className="font-medium">{holder.key}</span> <span className="text-muted-foreground">{holder.title}</span></span>
          <span className="shrink-0 text-muted-foreground">{holder.reasons.map((reason) => REASON_TEXT[reason]).join(", ")}</span>
        </>;
        return <li key={holder.taskId}>
          {onOpenCard ? <button type="button" className={cn(row, "w-full cursor-pointer text-left hover:bg-state-hover focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring")} onClick={() => onOpenCard(holder.key)}>{content}</button>
            : <div className={row}>{content}</div>}
        </li>;
      })}
    </ul>
  );
}

const summary = (data: Data) => `${data.count}${data.limit === null ? "" : ` of ${data.limit}`} active`;

/** The top bar's section for a project: how many cards hold a slot, who they are, and the limit itself. */
export function ActiveLimitMenu({ projectId }: { projectId: string }) {
  const { data, save, busy, message } = useActiveLimit(projectId);
  const navigation = useTasksNavigation();
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const pending = data.pending ? ` (${data.pending} starting)` : "";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span className="ml-2 flex shrink-0 items-center gap-1.5">
        <span className="whitespace-nowrap text-xs text-muted-foreground">Active cards</span>
        <PopoverTrigger asChild>
          <Button type="button" size="sm" variant="outline" aria-label={`Active cards: ${summary(data)}${pending}`}
            className={cn("h-6 min-w-11 gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-normal shadow-none", data.overLimit && "border-warning text-warning hover:text-warning")}>
            <span>{data.count}{data.limit === null ? "" : ` of ${data.limit}`}{pending}</span>
            <Icon name="ChevronDown" className={cn("size-3 shrink-0", !data.overLimit && "text-muted-foreground")} />
          </Button>
        </PopoverTrigger>
      </span>
      <PopoverContent align="start" className="w-96 space-y-2 p-3 text-xs">
        <p className="text-sm font-medium">Active cards</p>
        <p className="text-muted-foreground">{summary(data)}{data.limit === null ? ": no limit is set." : data.overLimit ? ": above the limit, nothing is stopped; new starts wait." : "."}{data.verified ? "" : " The host could not be read for some cards; the count keeps what it cannot disprove."}</p>
        <Holders data={data} onOpenCard={(taskKey) => {
          setOpen(false);
          navigation.go({ kind: "task", taskKey });
        }} />
        <LimitEditor data={data} busy={busy} save={save} />
        {data.limit !== null && !data.enablement.allowed ? <p className="text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
        {message ? <p role="alert" className="text-destructive">{message}</p> : null}
      </PopoverContent>
    </Popover>
  );
}

/** The project settings section: the same limit, the cards holding slots, the owner's process cards and the latest admission decisions. */
export function ActiveLimitSettings({ projectId }: { projectId: string }) {
  const { data, save, busy, message, query, rpc } = useActiveLimit(projectId);
  const saving = useSaveStatus();
  const [key, setKey] = useState("");
  const [processError, setProcessError] = useState<string | null>(null);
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
  const addProcess = async () => {
    setProcessError(null);
    try {
      const { task } = await rpc.call("getTaskByKey", { taskKey: key.trim() });
      if (!task || task.projectId !== projectId) { setProcessError(`${key.trim()} is not a card of this project`); return; }
      await saving.track(async () => { await rpc.call("updateProcessCard", { projectId, taskId: task.id, process: true }); await query.refresh(); }, undefined, "process");
      setKey("");
    } catch (error) { setProcessError(errorMessage(error)); }
  };
  return (
    <SettingsCard title="Active cards" description="Cap how many cards hold a slot at once." save={saving.status}
      details={<p>A card holds a slot while it has an available current lead (even idle in Planning, In Review or In Testing), a working session, a start in flight, or a paused state with an open delivery PR. Epics, process cards, closed cards and cards that only wait on you hold none. A new start, attach or promotion that needs a slot is refused at the limit; the start queue starts or reminds when one frees. Lowering the limit never stops anything. The machine's thread capacity is a separate limit.</p>}>
      {!data ? <p className="text-xs text-muted-foreground">{query.error ?? "Loading…"}</p> : (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">{summary(data)}{data.overLimit ? " — above the limit" : ""}</p>
          <LimitEditor data={data} busy={busy} save={save} label="Project active card limit" />
          {data.limit !== null && !data.enablement.allowed ? <p className="text-xs text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
          {message ? <p role="alert" className="text-xs text-destructive">{message}</p> : null}
          <Holders data={data} />
          {data.holders.filter((holder) => holder.reservation === "unknown" && holder.reservationId).map((holder) => (
            <div key={holder.taskId} className="flex items-center justify-between gap-2 text-xs">
              <span>{holder.key}: a launch has an unknown outcome and keeps its slot.</span>
              <Button size="sm" variant="outline" className="h-6" onClick={() => void rpc.call("releaseActiveCardReservation", { projectId, taskId: holder.taskId, reservationId: holder.reservationId! }).then(() => query.refresh())}>Release {holder.key}</Button>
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
          <div className="space-y-1">
            <p className="text-xs font-medium">Process cards (hold no slot)</p>
            <ul aria-label="Process cards" className="space-y-1 text-xs">
              {data.processCards.length === 0 ? <li className="text-muted-foreground">None.</li> : null}
              {data.processCards.map((card) => (
                <li key={card.taskId} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate"><span className="font-medium">{card.key}</span> <span className="text-muted-foreground">{card.title}</span></span>
                  <Button size="sm" variant="ghost" className="h-6" onClick={() => void saving.track(async () => { await rpc.call("updateProcessCard", { projectId, taskId: card.taskId, process: false }); await query.refresh(); }, undefined, "process")}>Remove {card.key}</Button>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-2">
              <Input aria-label="Process card key" placeholder="Card key" className="h-7 w-32 text-xs" value={key} onChange={(event) => setKey(event.target.value)} />
              <Button size="sm" variant="outline" className="h-7" disabled={!key.trim()} onClick={() => void addProcess()}>Add process card</Button>
            </div>
            {processError ? <p role="alert" className="text-xs text-destructive">{processError}</p> : null}
          </div>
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
