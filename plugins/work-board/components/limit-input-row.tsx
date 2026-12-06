import { useId, useRef, useState } from "react";
import { Input } from "@/components/ui/input";

/** The caller keys this row to the stored setting or revision it was read from. */
export function LimitInputRow({ label, hint, value, max, placeholder, busy, save }: {
  label: string; hint: string; value: number | null; max: number; placeholder: string;
  busy: boolean; save: (value: number | null) => Promise<boolean>;
}) {
  const id = useId();
  const [draft, setDraft] = useState({ text: value === null ? "" : String(value), badInput: false });
  const pending = useRef(false);
  const number = draft.text === "" ? null : Number(draft.text);
  const valid = !draft.badInput && (number === null || (Number.isInteger(number) && number >= 1 && number <= max));
  const flush = async (input: HTMLInputElement) => {
    if (busy || pending.current || !valid || input.validity.badInput || number === value) return;
    pending.current = true;
    try { await save(number); } finally { pending.current = false; }
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <label htmlFor={id} className="text-sm">{label}</label>
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>
        </div>
        <Input id={id} aria-describedby={valid ? `${id}-hint` : `${id}-hint ${id}-error`} aria-invalid={!valid || undefined}
          type="number" inputMode="numeric" min={1} max={max} className="h-7 w-28 shrink-0 text-xs"
          value={draft.text} placeholder={placeholder} disabled={busy}
          onChange={(event) => setDraft({ text: event.currentTarget.value, badInput: event.currentTarget.validity.badInput })}
          onBlur={(event) => void flush(event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void flush(event.currentTarget);
          }} />
      </div>
      {!valid ? <p id={`${id}-error`} role="alert" className="text-xs text-destructive">Use a whole number from 1 to {max}, or leave it empty.</p> : null}
    </div>
  );
}
