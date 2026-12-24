import { useId, useState, type FocusEventHandler, type PointerEventHandler, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "../shared/errors.js";

/** An action's result that ends its write without Saved or Failed, e.g. a refusal the card shows as a conflict. */
export const NOT_SAVED = Symbol("not saved");

type Failure = { error: string; retry: () => void };
/** Writes in flight, the failures still unresolved (one per key), and whether any write has saved. */
export type SaveStatus = { saving: number; failures: Partial<Record<string, Failure>>; saved: boolean };

/**
 * The save status of one card's autosaving controls. `track` runs one write under `key` (one per field or control) and
 * shows Saving…, Saved, or Failed with a Retry that runs `retry` (by default the same write again). A failure stays
 * until a later write of the same key saves or is refused, whatever the other keys do; `forget` drops one whose value
 * was replaced, reloaded, discarded or reverted.
 */
export function useSaveStatus() {
  const [status, setStatus] = useState<SaveStatus>({ saving: 0, failures: {}, saved: false });
  const without = (failures: SaveStatus["failures"], key: string) => {
    const { [key]: _resolved, ...rest } = failures;
    return rest;
  };
  const track = async (action: () => Promise<unknown>, retry?: () => void, key = ""): Promise<boolean> => {
    setStatus((current) => ({ ...current, saving: current.saving + 1 }));
    try {
      const result = await action();
      const saved = result !== NOT_SAVED;
      // A refusal (NOT_SAVED, e.g. a conflict with Reload) replaces the key's failure too: its Retry would be refused.
      setStatus((current) => ({ saving: current.saving - 1, saved: current.saved || saved, failures: without(current.failures, key) }));
      return saved;
    } catch (failure) {
      const entry = { error: errorMessage(failure), retry: retry ?? (() => void track(action, undefined, key)) };
      setStatus((current) => ({ ...current, saving: current.saving - 1, failures: { ...current.failures, [key]: entry } }));
      return false;
    }
  };
  const forget = (key = "") => setStatus((current) => (current.failures[key] ? { ...current, failures: without(current.failures, key) } : current));
  return { status, busy: status.saving > 0, track, forget };
}

/** The Saving…, Saved or Failed line of one set of controls; a card shows its own in its header. */
export function SaveIndicator({ status, testId = "save-status" }: { status: SaveStatus; testId?: string }) {
  const failures = Object.entries(status.failures).filter((entry): entry is [string, Failure] => entry[1] !== undefined);
  if (failures.length) return (
    <span role="alert" className="flex flex-col items-end gap-1 text-xs text-destructive" data-testid={testId}>
      {failures.map(([key, failure]) => (
        <span key={key} className="flex flex-wrap items-center gap-1">
          Failed: {failure.error}
          <Button size="sm" variant="ghost" className="h-7 px-2" onClick={failure.retry}>Retry</Button>
        </span>
      ))}
    </span>
  );
  if (!status.saving && !status.saved) return null;
  return <span role="status" className="text-xs text-muted-foreground" data-testid={testId}>{status.saving ? "Saving…" : "Saved"}</span>;
}

/** The full explanation of a setting, behind an ⓘ button, so the line under the setting can stay short. It opens on click or tap. */
export function InfoButton({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon" className="size-6 shrink-0 text-muted-foreground" aria-label={`About ${label}`}>
          <Icon name="Info" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-w-80 space-y-1.5 text-xs" mobileTitle={label}>{children}</PopoverContent>
    </Popover>
  );
}

/** One settings section: a region named by its `h3` heading, with a one-line description and its controls' save status. */
export function SettingsCard({ title, description, details, children, actions, status, save, onFocus, onBlur, onPointerDown }: {
  title: string; description: ReactNode; details?: ReactNode; children?: ReactNode; actions?: ReactNode; status?: ReactNode; save?: SaveStatus;
  onFocus?: FocusEventHandler<HTMLElement>; onBlur?: FocusEventHandler<HTMLElement>; onPointerDown?: PointerEventHandler<HTMLElement>;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-4 rounded-lg border border-border bg-background p-4" onFocus={onFocus} onBlur={onBlur} onPointerDown={onPointerDown}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-1">
            <h3 id={id} className="text-sm font-medium">{title}</h3>
            {details ? <InfoButton label={title}>{details}</InfoButton> : null}
          </div>
          <p className="text-xs text-muted-foreground">{description}</p>
          {status}
        </div>
        {actions || save ? <div className="flex flex-wrap items-center gap-2">{save ? <SaveIndicator status={save} /> : null}{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** A label, with its hint under it, beside its control; one column on a viewport of 460px or less. */
export function ColumnRow({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 text-sm max-[460px]:grid-cols-[minmax(0,1fr)] max-[460px]:gap-y-[5px]">
      <div className="min-w-0 space-y-[3px] pt-[5px] max-[460px]:pt-0">{label}{hint}</div>
      {children}
    </div>
  );
}

/** A bordered list with its visible label. `trailingSpace` lines it up with a row whose control has an icon button after it. */
export function SelectRow<T extends string>({ label, ariaLabel = label, value, options, disabled, onChange, hint, details, trailingSpace, columns, children }: {
  label: string; ariaLabel?: string; value: T; options: readonly (readonly [T, string])[]; disabled: boolean; onChange: (value: T) => void; hint?: ReactNode; details?: ReactNode; trailingSpace?: boolean;
  /** Lays the row out as a `ColumnRow`: the hint sits under the label, not under the whole row. */
  columns?: boolean; children?: ReactNode;
}) {
  const id = useId();
  const select = (
    <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger aria-label={ariaLabel} aria-describedby={hint ? `${id}-hint` : undefined} className="h-8 w-48"><SelectValue /></SelectTrigger>
      <SelectContent>
        {options.map(([option, text]) => <SelectItem key={option} value={option}>{text}</SelectItem>)}
      </SelectContent>
    </Select>
  );
  const name = <span className="flex min-w-0 items-center gap-1">{label}{details ? <InfoButton label={ariaLabel}>{details}</InfoButton> : null}</span>;
  const hintText = hint ? <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p> : null;
  const control = trailingSpace ? <div className="flex items-center gap-2">{select}<span aria-hidden className="size-7 shrink-0" /></div> : select;
  return (
    <div className="space-y-1">
      {columns ? <ColumnRow label={name} hint={hintText}>{control}</ColumnRow> : <>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">{name}{control}</div>
        {hintText}
      </>}
      {children}
    </div>
  );
}

/** A switch with its visible label and, when given, a hint that describes it. */
export function SwitchRow({ label, checked, disabled, onChange, hint, details, children }: {
  label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void; hint?: ReactNode; details?: ReactNode; children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="flex min-w-0 items-center gap-1">
          <label htmlFor={id} className="min-w-0 cursor-pointer [overflow-wrap:anywhere]">{label}</label>
          {details ? <InfoButton label={label}>{details}</InfoButton> : null}
        </span>
        <Switch id={id} aria-label={label} aria-describedby={hint ? `${id}-hint` : undefined} checked={checked} disabled={disabled} onCheckedChange={onChange} />
      </div>
      {hint ? <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p> : null}
      {children}
    </div>
  );
}
