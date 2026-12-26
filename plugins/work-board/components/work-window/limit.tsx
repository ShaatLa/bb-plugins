import { useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ACTIVE_CARD_LIMIT_MAX, type AutoLimitKey, type AutoReason as Reason } from "../../shared/active-limit.js";
import { errorMessage } from "../../shared/errors.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { LimitInputRow } from "../limit-input-row";

/** The server's count, holders and writes; the limit write is checked against the revision it was read at. */
export function useActiveLimit(projectId: string) {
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
  return { query, data, save, saveAuto, busy, message, setMessage };
}

export type ActiveLimit = ReturnType<typeof useActiveLimit>;
export type LimitData = NonNullable<ActiveLimit["data"]>;

/** A time of day: the clock alone today, with the date otherwise. */
export function changeTime(iso: string): string {
  const at = new Date(iso);
  const clock = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? clock : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${clock}`;
}

/** What the collapsed limit says in the Active header. */
export function limitLabel(data: LimitData): string {
  const { enabled, min, max } = data.auto;
  if (!enabled) return data.limit === null ? "off" : "manual";
  return min !== null && max !== null ? `automatic, ${min} to ${max}` : "automatic";
}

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
function AutoReason({ data }: { data: LimitData }) {
  const { min, max, slotsCut, check } = data.auto;
  const bounded = min !== null && max !== null;
  const shown = bounded && data.limit !== null ? check : null;
  return (
    <div data-testid="auto-limit-reason" className="space-y-2">
      {!bounded ? <p>Set both bounds to start.</p> : !shown ? <p>Not checked yet. The first check is within 10 minutes.</p> : null}
      {/* A settings change drops the check's words and time, not what the queue has taken off. */}
      {data.limit !== null && (shown || slotsCut > 0) ? <>
        <AutoPart label="Subscriptions" value={String(data.limit + slotsCut)} reason={shown?.subscriptions} />
        {slotsCut > 0 || shown?.slots ? <AutoPart label="Slots queue" value={slotsCut ? `−${slotsCut}` : "0"} reason={shown?.slots} /> : null}
      </> : null}
      {shown ? <p className="text-muted-foreground">Checked at {changeTime(shown.at)}.</p> : null}
    </div>
  );
}

/** The limit opened from the Active header: its mode and numbers, the started cards, and the order of a freed slot. */
export function LimitSettings({ limit }: { limit: ActiveLimit & { data: LimitData } }) {
  const { data, busy, save, saveAuto } = limit;
  const { enabled, min, max } = data.auto;
  const { started, cap, datePaused } = data.startCap;
  return (
    <div data-testid="limit-settings" className="mb-1.5 grid gap-2 border-b border-border px-3 pb-3 pt-1 leading-relaxed">
      <Tabs value={enabled ? "automatic" : "manual"} activationMode="manual" onValueChange={(mode) => void saveAuto("activeCardLimitAuto", mode === "automatic" ? "on" : "off")}>
        <div className="flex min-h-7 items-center justify-between gap-3">
          <span>Mode</span>
          <TabsList aria-label="Limit mode" className="h-8">
            <TabsTrigger value="manual" className="text-xs">Manual</TabsTrigger>
            <TabsTrigger value="automatic" className="text-xs">Automatic</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="manual">
          <LimitInputRow key={data.revision} value={data.limit} busy={busy} save={save} label="Cards"
            hint="Leave empty to turn off the limit." placeholder="Off" max={ACTIVE_CARD_LIMIT_MAX} />
        </TabsContent>
        <TabsContent value="automatic" className="space-y-2">
          <div className="flex items-start justify-between gap-3">
            <span className="pt-1">Between</span>
            <span className="flex items-start gap-2">
              <BoundInput key={`min-${min}`} label="Lower bound" value={min} other={max} upper={false} save={(value) => saveAuto("activeCardLimitMin", value)} />
              <span className="pt-1.5 text-muted-foreground">and</span>
              <BoundInput key={`max-${max}`} label="Upper bound" value={max} other={min} upper save={(value) => saveAuto("activeCardLimitMax", value)} />
            </span>
          </div>
          <AutoReason data={data} />
        </TabsContent>
      </Tabs>
      {data.limit !== null && cap !== null ? <p className="text-muted-foreground">{started} of {cap} started (2× limit).{datePaused ? ` ${datePaused} paused until a date not counted.` : ""}</p> : null}
      <div className="text-muted-foreground">
        <p data-testid="freed-slot-order">Freed slot goes to: Urgent → Last step → Started → New.</p>
        <p>Last step: the card's work is approved and released, with no development since.</p>
      </div>
    </div>
  );
}
