import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { OVER_LIMIT_ACTOR, SLOT_RULES } from "../../shared/active-limit.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksRpc } from "../../shell/data.js";
import { changeTime, limitLabel, LimitSettings, type ActiveLimit, type LimitData } from "./limit";
import { CardTitle, LINE, Note, ROW, Section, Status, Tag } from "./row";

type Holder = LimitData["holders"][number];
type Attempt = LimitData["gateAttempts"][number];

const REASON_TEXT = { lead: "lead", work: "working", reservation: "start reserved", delivery: "start in flight", open_pr: "open PR", turn: "turn starting" } as const;

const stateOf = (holder: Holder) => holder.reasons.includes("work") ? "working" : holder.reasons.some((reason) => reason === "reservation" || reason === "delivery" || reason === "turn") ? "starting" : "idle";

/** Where the slot came from and what keeps it: the row's tooltip. */
function holderTip(holder: Holder): string {
  return [
    holder.origin ? `Slot since ${changeTime(holder.origin.at)}, ${holder.origin.path}` : null,
    holder.origin?.cause,
    `Keeps the slot: ${holder.reasons.map((reason) => REASON_TEXT[reason]).join(", ")}`,
    holder.overLimitAssignedAt ? `Latest over-limit exception by ${OVER_LIMIT_ACTOR}: ${new Date(holder.overLimitAssignedAt).toLocaleString()}. This is history; it does not keep the slot.` : null,
  ].filter(Boolean).join("\n");
}

/** The owner's request, with its reason, that Spawn Gate settle one launch from its own evidence. Nothing is released from here. */
function GateLine({ attempt, busy, ask }: { attempt: Attempt; busy: boolean; ask: (attempt: Attempt, reason: string) => void }) {
  const [reason, setReason] = useState("");
  return (
    <div data-testid="gate-attempt" className={cn(LINE, "flex-col items-stretch")}>
      <span className="break-words">Spawn Gate launch not yet settled: {attempt.state.replaceAll("_", " ")}{attempt.pendingReason ? `: ${attempt.pendingReason}` : ""}</span>
      <span className="flex flex-wrap items-center gap-1.5">
        <Input aria-label={`Reconciliation reason for ${attempt.key}`} placeholder="Why (recorded in the log)" className="h-6 min-w-40 flex-1 text-xs" maxLength={300} value={reason} onChange={(event) => setReason(event.target.value)} />
        <Button type="button" size="sm" variant="outline" className="h-6 shrink-0 text-[11px]" disabled={!reason.trim() || busy} onClick={() => ask(attempt, reason)}>Ask Spawn Gate to reconcile</Button>
      </span>
      <span>The slot stays held until Spawn Gate settles the launch from its own evidence; this request frees nothing by itself.</span>
    </div>
  );
}

function StuckLine({ text, cardKey, busy, release }: { text: string; cardKey: string; busy: boolean; release: () => void }) {
  return (
    <div data-testid="stuck-launch" className={cn(LINE, "items-center justify-between")}>
      <span>{text}</span>
      <Button type="button" size="sm" variant="outline" className="h-[22px] shrink-0 text-[11px]" aria-label={`Release ${cardKey}`} disabled={busy} onClick={release}>Release</Button>
    </div>
  );
}

/** The cards that hold a slot, the limit folded into the header, and what is wrong with the count. */
export function ActiveSection({ projectId, limit, errors, onOpenCard, onExpand }: { projectId: string; limit: ActiveLimit; errors: readonly (string | null)[]; onOpenCard: (key: string) => void; onExpand: () => void }) {
  const rpc = useTasksRpc();
  const { data, message, setMessage, query } = limit;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reconcileNote, setReconcileNote] = useState<string | null>(null);
  // Both reads can fail with the same words; each is said once.
  const alerts = [...new Set([query.error, message, ...errors].filter((text): text is string => Boolean(text)))];
  const notes = alerts.map((text) => <p key={text} role="alert" className="px-3 pb-1.5 text-destructive">{text}</p>);

  if (!data) return <Section title="Active" count="">{query.error ? null : <Note>Loading…</Note>}{notes}</Section>;

  const release = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setMessage(null);
    try {
      await call();
      await query.refresh();
    } catch (error) { setMessage(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const reconcile = async (attempt: Attempt, reason: string) => {
    setBusy(true);
    setReconcileNote(null);
    try {
      const answer = await rpc.call("requestGateReconciliation", { projectId, taskId: attempt.taskId, reservationId: attempt.reservationId, reason });
      setReconcileNote(answer.message);
      await query.refresh();
    } catch (error) { setReconcileNote(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const attempts = data.gateAttempts.filter((attempt) => attempt.state !== "reserved");
  const gateLines = (taskId: string) => attempts.filter((attempt) => attempt.taskId === taskId).map((attempt) => <GateLine key={attempt.reservationId} attempt={attempt} busy={busy} ask={(a, reason) => void reconcile(a, reason)} />);
  // A launch Spawn Gate has not settled may belong to a card that holds no slot; it still needs its row.
  const loose = [...new Map(attempts.filter((attempt) => !data.holders.some((holder) => holder.taskId === attempt.taskId)).map((attempt) => [attempt.taskId, attempt])).values()];

  return (
    <Section title="Active" count={`${data.count}${data.limit === null ? "" : ` of ${data.limit}`}`} over={data.overLimit}
      aside={(
        <button type="button" aria-expanded={open} className="ml-auto inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline focus-visible:outline-ring"
          onClick={() => { if (!open) onExpand(); setOpen(!open); }}>
          <span>Limit: {limitLabel(data)}</span>
          <Icon name="ChevronDown" className={cn("size-3 shrink-0", open && "rotate-180")} />
        </button>
      )}>
      {open ? <LimitSettings limit={{ ...limit, data }} /> : null}
      {data.overLimit ? <Note warn>Above the limit: nothing is stopped, new starts wait.</Note> : null}
      {data.verified ? null : <Note>The host could not be read for some cards, or could not show which card a running session works on; the count is unverified and may be short, so a new slot is not proof that one is free.</Note>}
      {data.limit !== null && !data.enablement.allowed ? <Note>Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</Note> : null}
      {data.unresolved?.map((item) => <Note key={item.taskId}>{item.key} · {item.threadId}: {item.reason}. {item.recovery}</Note>)}
      {reconcileNote ? <p role="status" className="px-3 pb-1.5 text-muted-foreground">{reconcileNote}</p> : null}
      {notes}
      {data.holders.length || loose.length ? (
        <ul aria-label="Cards holding a slot">
          {data.holders.map((holder) => {
            const state = stateOf(holder);
            const rule = SLOT_RULES.find((name) => holder.origin?.cause.startsWith(`${name}:`));
            const unknown = holder.reservation === "unknown" && holder.reservationId;
            const turn = holder.reasons.includes("turn") && !holder.reasons.includes("work") && holder.turnClaim;
            return (
              <li key={holder.taskId} data-row className={ROW}>
                <span aria-hidden className={cn("col-start-1 size-[7px] justify-self-center rounded-full border-[1.5px]", state === "idle" || unknown ? "border-muted-foreground" : "border-[var(--brand,#2563eb)] bg-[var(--brand,#2563eb)]")} />
                <CardTitle fastTrack={holder.fastTrack} cardKey={holder.key} title={holder.title} tip={holderTip(holder)} onOpen={() => onOpenCard(holder.key)} />
                <Status>{rule === "Urgent" || rule === "Last step" ? <Tag kind={rule} /> : null}<span>{state}</span></Status>
                {unknown ? <StuckLine cardKey={holder.key} busy={busy} text="The launch has an unknown outcome and keeps its slot."
                  release={() => void release(() => rpc.call("releaseActiveCardReservation", { projectId, taskId: holder.taskId, reservationId: holder.reservationId! }))} /> : null}
                {turn ? <StuckLine cardKey={holder.key} busy={busy} text="A turn was let through and keeps its slot until the host shows it."
                  release={() => void release(() => rpc.call("releaseTurnClaim", { projectId, taskId: holder.taskId, dispatchKey: holder.turnClaim!.dispatchKey, claimedAt: holder.turnClaim!.claimedAt }))} /> : null}
                {gateLines(holder.taskId)}
              </li>
            );
          })}
          {loose.map((attempt) => (
            <li key={attempt.taskId} data-row className={ROW}>
              <CardTitle cardKey={attempt.key} onOpen={() => onOpenCard(attempt.key)} />
              {gateLines(attempt.taskId)}
            </li>
          ))}
        </ul>
      ) : <Note>No card holds a slot.</Note>}
    </Section>
  );
}
