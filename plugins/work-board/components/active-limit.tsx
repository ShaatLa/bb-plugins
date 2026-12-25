import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { ACTIVE_CARD_LIMIT_MAX, FREED_SLOT_MODES, FREED_SLOT_MODE_KEY, FREED_SLOT_MODE_NAMES, OVER_LIMIT_ACTOR, SLOT_RULES, type AutoLimitKey, type AutoReason as Reason, type FreedSlotMode, type SlotRule } from "../shared/active-limit.js";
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
  // Settings of the automatic limit are written one after another, so a quick second field never meets the first still being saved.
  const writes = useRef<Promise<void>>(Promise.resolve());
  const saveAuto = (key: AutoLimitKey, value: "on" | "off" | number | null): Promise<void> => {
    writes.current = writes.current.then(async () => {
      setMessage(null);
      try {
        const result = await rpc.call("updateActiveCardAuto", { projectId, key, value });
        if (result.status !== "saved") setMessage(result.message ?? "Not saved");
        await query.refresh();
      } catch (error) { setMessage(errorMessage(error)); }
    });
    return writes.current;
  };
  const saveSlotMode = async (value: FreedSlotMode): Promise<void> => {
    setMessage(null);
    try {
      await rpc.call("config.set", { projectId, key: FREED_SLOT_MODE_KEY, value });
      await query.refresh();
    } catch (error) { setMessage(errorMessage(error)); }
  };
  return { query, data, save, saveAuto, saveSlotMode, busy, message, setMessage, rpc };
}

type Data = NonNullable<ReturnType<typeof useActiveLimit>["data"]>;

type SaveAuto = ReturnType<typeof useActiveLimit>["saveAuto"];

/** A time of the automatic limit: the clock alone today, with the date otherwise. */
function changeTime(iso: string): string {
  const at = new Date(iso);
  const clock = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? clock : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${clock}`;
}

/** `2026-12-23 14:05` of a log entry, in the viewer's time zone like the times of the automatic limit. */
const logTime = (iso: string) => new Date(iso).toLocaleString("sv-SE").slice(0, 16);

function BoundInput({ label, value, other, upper, save }: { label: string; value: number | null; other: number | null; upper: boolean; save: (value: number | null) => Promise<void> }) {
  const [draft, setDraft] = useState({ text: value === null ? "" : String(value), badInput: false });
  const number = draft.text === "" ? null : Number(draft.text);
  const inRange = !draft.badInput && (number === null || (Number.isInteger(number) && number >= 1 && number <= ACTIVE_CARD_LIMIT_MAX));
  const crossed = inRange && number !== null && other !== null && (upper ? number < other : number > other);
  const problem = !inRange ? `Use a whole number from 1 to ${ACTIVE_CARD_LIMIT_MAX}.` : crossed ? "The lower bound must not be above the upper one." : null;
  const flush = (input: HTMLInputElement) => { if (!problem && !input.validity.badInput && number !== value) void save(number); };
  return (
    <span className="flex flex-col items-end gap-1">
      <Input aria-label={label} aria-invalid={problem ? true : undefined} type="number" inputMode="numeric" min={1} max={ACTIVE_CARD_LIMIT_MAX} className="h-7 w-16 text-right text-xs"
        value={draft.text}
        onChange={(event) => setDraft({ text: event.currentTarget.value, badInput: event.currentTarget.validity.badInput })}
        onBlur={(event) => flush(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          flush(event.currentTarget);
        }} />
      {problem ? <span role="alert" className="max-w-40 text-right text-destructive">{problem}</span> : null}
    </span>
  );
}

/** One part of the automatic limit: its number, and why it is as it is at the last check. */
function AutoPart({ label, value, reason }: { label: string; value: string; reason?: Reason | null }) {
  return (
    <div>
      <p className="flex justify-between gap-3 font-medium"><span>{label}</span><span>{value}</span></p>
      {reason ? <p className="text-muted-foreground">{reason.text}{reason.until ? ` Next step not before ${changeTime(reason.until)}.` : ""}</p> : null}
    </div>
  );
}

/** What the limit is made of: what the subscriptions allow, what the Slots queue takes off, and why neither moves. */
function AutoReason({ data }: { data: Data }) {
  const { min, max, slotsCut, check } = data.auto;
  const bounded = min !== null && max !== null;
  const shown = bounded && data.limit !== null ? check : null;
  return (
    <div data-testid="auto-limit-reason" className="space-y-2 border-t border-border pt-2 leading-relaxed">
      {!bounded ? <p>Set both bounds to start.</p> : !shown ? <p>Not checked yet. The first check is within 10 minutes.</p> : null}
      {/* A settings change drops the check's words and time, not what the queue has taken off. */}
      {data.limit !== null && (shown || slotsCut > 0) ? <>
        <AutoPart label="Subscriptions" value={String(data.limit + slotsCut)} reason={shown?.subscriptions} />
        {slotsCut > 0 || shown?.slots ? <AutoPart label="Slots queue" value={slotsCut ? `−${slotsCut}` : "0"} reason={shown?.slots} /> : null}
      </> : null}
      <p className="flex justify-between gap-3 border-t border-border pt-1.5 font-semibold"><span>Limit now</span><span>{data.limit ?? "Off"}</span></p>
      {shown ? <p className="text-muted-foreground">Checked at {changeTime(shown.at)}.</p> : null}
    </div>
  );
}

/** The limit's two modes: a number the owner sets, or bounds inside which Work Board moves it. Only the chosen mode's fields are shown. */
function LimitControl({ data, busy, save, saveAuto }: { data: Data; busy: boolean; save: (limit: number | null) => Promise<boolean>; saveAuto: SaveAuto }) {
  const { enabled, min, max } = data.auto;
  return (
    <Tabs value={enabled ? "automatic" : "manual"} activationMode="manual" onValueChange={(mode) => void saveAuto("activeCardLimitAuto", mode === "automatic" ? "on" : "off")}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">Limit</span>
        <TabsList aria-label="Limit mode" className="h-8">
          <TabsTrigger value="manual" className="text-xs">Manual</TabsTrigger>
          <TabsTrigger value="automatic" className="text-xs">Automatic</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="manual" className="text-xs">
        <LimitInputRow key={data.revision} value={data.limit} busy={busy} save={save} label="Cards"
          hint="Leave empty to turn off the limit." placeholder="Off" max={ACTIVE_CARD_LIMIT_MAX} />
      </TabsContent>
      <TabsContent value="automatic" className="space-y-2 text-xs">
        <div className="flex items-start justify-between gap-3">
          <span className="pt-1 text-sm">Between</span>
          <span className="flex items-start gap-2">
            <BoundInput key={`min-${min}`} label="Lower bound" value={min} other={max} upper={false} save={(value) => saveAuto("activeCardLimitMin", value)} />
            <span className="pt-1.5 text-muted-foreground">and</span>
            <BoundInput key={`max-${max}`} label="Upper bound" value={max} other={min} upper save={(value) => saveAuto("activeCardLimitMax", value)} />
          </span>
        </div>
        <AutoReason data={data} />
      </TabsContent>
    </Tabs>
  );
}

/** Which card a freed slot goes to first, and what that order is. */
function FreedSlot({ data, save }: { data: Data; save: (mode: FreedSlotMode) => Promise<void> }) {
  const { freedSlotMode: mode, startCap: { cap } } = data;
  const order = mode === "finish_first" ? "Urgent → Last step → Started → New" : "Urgent → Started (oldest first) → New";
  return (
    <Tabs value={mode} activationMode="manual" onValueChange={(value) => void save(value as FreedSlotMode)} className="space-y-2 border-t border-border pt-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">Freed slot</span>
        <TabsList aria-label="Freed slot mode" className="h-8">
          {FREED_SLOT_MODES.map((value) => <TabsTrigger key={value} value={value} className="text-xs">{FREED_SLOT_MODE_NAMES[value]}</TabsTrigger>)}
        </TabsList>
      </div>
      <p data-testid="freed-slot-hint" className="text-xs text-muted-foreground">Order: {order}.{cap === null ? "" : ` New starts stop at ${cap} started (2× limit; urgent exempt).`}</p>
    </Tabs>
  );
}

/** The counts above the holders: active against the limit, and started against its cap. */
function Summary({ data }: { data: Data }) {
  const { started, cap, datePaused } = data.startCap;
  const full = cap !== null && started >= cap;
  const unverified = data.verified ? "" : " The host could not be read for some cards, or could not show which card a running session works on; the count is unverified and may be short, so a new slot is not proof that one is free.";
  const counts = `${started} of ${cap} started (2× limit)`;
  return (
    <p className="text-muted-foreground">
      {summary(data)}
      {data.limit === null ? ": no limit is set." : <>
        {data.overLimit ? ": above the limit, nothing is stopped; new starts wait." : ""}
        {cap === null ? (data.overLimit ? "" : ".") : <>{" · "}{full ? <><span className="font-medium text-warning">{counts}</span>: new starts wait until a card finishes; urgent still starts.</> : `${counts}.`}</>}
        {datePaused ? ` ${datePaused} paused until a date not counted.` : ""}
      </>}
      {unverified}
    </p>
  );
}

const RULE_TAG: Record<SlotRule, string> = { Urgent: "border-destructive text-destructive", "Last step": "border-[var(--brand,#2563eb)] text-[var(--brand,#2563eb)]", Started: "border-border bg-muted text-foreground", New: "border-border bg-muted text-foreground" };
const ruleOf = (cause: string | undefined) => SLOT_RULES.find((rule) => cause?.startsWith(`${rule}:`));
function RuleTag({ rule }: { rule: SlotRule }) {
  return <span className={cn("mr-1 inline-block rounded border px-1 text-[11px] font-medium", RULE_TAG[rule])}>{rule}</span>;
}

function Holders({ data, onOpenCard }: { data: Data; onOpenCard?: (key: string) => void }) {
  if (!data.holders.length) return <p className="text-xs text-muted-foreground">No card holds a slot.</p>;
  const row = "flex flex-wrap items-center justify-between gap-x-2 px-2 py-1";
  return (
    <ul aria-label="Cards holding a slot" className="divide-y divide-border rounded-md border border-border text-xs">
      {data.holders.map((holder) => {
        const rule = ruleOf(holder.origin?.cause);
        const content = <>
          <span className="min-w-0 flex-1 basis-0"><span className="block truncate"><span className="font-medium">{holder.key}</span> <span className="text-muted-foreground">{holder.title}</span></span>
            <span className="block text-muted-foreground" title={holder.origin?.cause}>{rule ? <RuleTag rule={rule} /> : null}{holder.origin ? `${holder.origin.path}, ${changeTime(holder.origin.at)}` : "Path unknown"}</span></span>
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
  const { data, save, saveAuto, saveSlotMode, busy, message } = useActiveLimit(projectId);
  const navigation = useTasksNavigation();
  const [open, setOpen] = useState(false);
  if (!data) return null;
  const pending = data.pending ? ` (${data.pending} starting)` : "";
  // Part of the limit is taken off because of the Slots queue.
  const arrow = data.auto.slotsCut > 0 ? " ↓" : "";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span className="ml-2 flex shrink-0 items-center gap-1.5">
        <span className={cn("whitespace-nowrap text-xs text-muted-foreground @[0px]:hidden @[480px]:inline", labelClassName)}>Active cards</span>
        <PopoverTrigger asChild>
          <Button type="button" size="sm" variant="outline" aria-label={`Active cards: ${summary(data)}${pending}`}
            className={cn("h-6 min-w-11 gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-normal shadow-none", data.overLimit && "border-warning text-warning hover:text-warning")}>
            <span data-state={data.overLimit ? "warning" : undefined}>{data.count}{data.limit === null ? "" : ` of ${data.limit}`}{pending}{arrow}</span>
            <Icon name="ChevronDown" className={cn("size-3 shrink-0", !data.overLimit && "text-muted-foreground")} />
          </Button>
        </PopoverTrigger>
      </span>
      <PopoverContent align="start" className="w-96 space-y-2 p-3 text-xs">
        <p className="text-sm font-medium">Active cards</p>
        <Summary data={data} />
        <Holders data={data} onOpenCard={(taskKey) => {
          setOpen(false);
          navigation.go({ kind: "task", taskKey });
        }} />
        <Unresolved data={data} />
        <LimitControl data={data} busy={busy} save={save} saveAuto={saveAuto} />
        {data.limit !== null && !data.enablement.allowed ? <p className="text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
        <FreedSlot data={data} save={saveSlotMode} />
        {message ? <p role="alert" className="text-destructive">{message}</p> : null}
      </PopoverContent>
    </Popover>
  );
}

/** The project settings section: the same limit, the cards holding slots, and the latest admission decisions. */
export function ActiveLimitSettings({ projectId }: { projectId: string }) {
  const { data, save, saveAuto, saveSlotMode, busy, message, query, rpc } = useActiveLimit(projectId);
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
    <SettingsCard title="Active cards" description="Cap how many cards hold a slot at once, and choose which card gets the next free slot."
      details={<><p>A card holds a slot while it has an available current lead (even idle in Planning, In Review or In Testing), a working session, a start in flight, or a paused state with an open delivery PR. Epics, closed cards and cards that only wait on you hold none. A new start, attach or promotion that needs a slot is refused at the limit; the start queue starts or reminds when one frees. Lowering the limit never stops anything. In Automatic mode the limit is what the subscriptions allow minus what the Slots queue takes off, inside your bounds. Subscriptions: one step at most every six hours, from the Tokenomos forecast. Slots queue, the average number of heavy runs waiting longer than a minute over the last hour: from 3 the limit does not grow; from 7 it goes down by 1 every hour; below 3 the reduction comes off by 1 every hour. Without Slots only the subscriptions decide. The machine's thread capacity is a separate limit.</p>
        <p><strong>Freed slot:</strong> Urgent cards (priority Urgent) always take the next free slot first. In <em>Finish first</em>, last-step cards (In Review / In Testing) come next, then other returning started cards, then new queue cards. In <em>Start more</em>, returning started cards go oldest-first, then new queue cards. The active-card limit stays strict (no +1 overage).</p>
        <p><strong>Started cap:</strong> automatically set to 2× the active-card limit. Cards paused only until a date (without waiting for a PR or another card) are not counted. When the started cap is reached, the queue stops starting new cards until one finishes; Urgent cards are exempt.</p></>}>
      {!data ? <p className="text-xs text-muted-foreground">{query.error ?? "Loading…"}</p> : (
        <div className="space-y-3">
          <div className="text-xs"><Summary data={data} /></div>
          <LimitControl data={data} busy={busy} save={save} saveAuto={saveAuto} />
          {data.limit !== null && !data.enablement.allowed ? <p className="text-xs text-muted-foreground">Starts through Spawn Gate are held while Spawn Gate does not support slot reservation.</p> : null}
          <FreedSlot data={data} save={saveSlotMode} />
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
                {data.audit.slice(0, 8).map((entry) => <li key={entry.id}>{logTime(entry.at)} · {entry.outcome}{entry.taskKey ? ` ${entry.taskKey}` : ""} · {entry.path} · {entry.cause}</li>)}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </SettingsCard>
  );
}
