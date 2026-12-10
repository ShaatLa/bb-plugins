import { useId, useRef, useState, type ReactNode } from "react";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsBadge, SettingsRowList } from "./components/ui/settings-section";
import { Summary } from "./components/ui/summary";
import { cn } from "./lib/utils";

export const rowClass = "py-3 first:pt-0 last:pb-0";
export const errorClass = "text-xs text-destructive-text";
export const minutes = (value: number) => value % 60 ? `${value} min` : `${value / 60} h`;

/** What a field needs from the page: the server's refusal of its last write, and a way to forget it once the user edits. */
export type FieldFeedback = { error?: string | null; onEdit?: () => void };

/**
 * One setting: title and hint on the left, control on the right while the row is at least 24 rem wide, otherwise the control sits under them.
 * The row is its own container, so a narrow panel in a wide window stacks the way a narrow window does. The error spans the row.
 */
export function Row({ label, badge, description, error, errorId, children }: { label: string; badge?: string; description?: ReactNode; error?: string | null; errorId?: string; children: ReactNode }) {
  return <div className={cn(rowClass, "@container min-w-0")}>
    <div className="flex min-w-0 flex-col gap-2 @sm:flex-row @sm:items-start @sm:justify-between @sm:gap-5">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><p className="min-w-0 break-words text-sm text-foreground">{label}</p>{badge && <SettingsBadge>{badge}</SettingsBadge>}</div>
        {description && <p className="mt-0.5 break-words text-xs leading-snug text-subtle-foreground/75">{description}</p>}
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 @sm:max-w-[58%] @sm:justify-end">{children}</div>
    </div>
    {error && <p id={errorId} role="alert" className={cn("mt-1.5 break-words", errorClass)}>{error}</p>}
  </div>;
}

/** A labelled field inside a machine block: label, hint, control, error, all in one narrow column that never exceeds its cell. */
export function Field({ label, htmlFor, hint, error, errorId, children }: { label: string; htmlFor: string; hint: ReactNode; error?: string | null; errorId?: string; children: ReactNode }) {
  return <div className="min-w-0 space-y-1">
    <label htmlFor={htmlFor} className="block break-words text-sm text-foreground">{label}</label>
    <p className="break-words text-xs leading-snug text-subtle-foreground/75">{hint}</p>
    <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
    {error && <p id={errorId} role="alert" className={cn("break-words", errorClass)}>{error}</p>}
  </div>;
}

// Rarely changed groups stay closed; the summary line shows their current values.
export function Collapsible({ title, summary, open, children }: { title: string; summary: string; open?: boolean; children: ReactNode }) {
  return <details open={open} className="space-y-3">
    <Summary className="min-w-0 gap-2"><h2 className="shrink-0 text-sm font-semibold text-foreground">{title}</h2><span className="min-w-0 truncate text-xs text-subtle-foreground/75">{summary}</span></Summary>
    <div className="rounded-lg border border-border bg-card px-4 py-3.5"><SettingsRowList>{children}</SettingsRowList></div>
  </details>;
}

export function Nested({ title, children }: { title: string; children: ReactNode }) {
  return <details className={rowClass}><Summary className="text-sm">{title}</Summary><div className="mt-3 border-t border-border pt-3"><SettingsRowList>{children}</SettingsRowList></div></details>;
}

export function ResetButton({ label, onReset }: { label: string; onReset: () => void }) {
  return <Button type="button" size="sm" variant="ghost" aria-label={`Reset ${label} to default`} onMouseDown={event => event.preventDefault()} onClick={onReset}>Reset</Button>;
}

/** Decimal syntax the old number input accepted: optional sign, digits with an optional point (`.5`, `5.`), optional exponent. No radix prefixes, `Infinity`, or separators. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Returns the number a draft means, or the sentence that tells the user what the field accepts. The text is checked as decimal syntax before it is converted. */
export function parseNumber(draft: string, min: number, max: number, step: number): number | string {
  const range = max >= 1e9 ? `at least ${min}` : `from ${min} to ${max}`;
  const text = draft.trim();
  const value = DECIMAL.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(value) || value < min || value > max || (step === 1 && !Number.isInteger(value))) return `Enter ${step === 1 ? "a whole number" : "a number"} ${range}.`;
  return value;
}

/**
 * Typing stays a local draft. Blur or Enter checks it: a bad draft stays in the field with its error and nothing is written;
 * a refused write (the page passes the refusal back as `error`) keeps the draft too. The draft clears only after a saved write.
 */
export function useNumberField({ value, min, max, step = 1, onCommit, error, onEdit }: { value: number | string; min: number; max: number; step?: number; onCommit: (value: number) => Promise<void> } & FieldFeedback) {
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const committing = useRef(false);
  async function commit() {
    if (draft === null || committing.current) return;
    const next = parseNumber(draft, min, max, step);
    if (typeof next === "string") { setProblem(next); return; }
    if (next === Number(value)) { setDraft(null); return; }
    committing.current = true;
    try { await onCommit(next); setDraft(null); } catch { /* the page shows the refusal at this field; the draft stays */ } finally { committing.current = false; }
  }
  const shown = problem ?? error ?? null;
  return {
    error: shown,
    discard: () => { setDraft(null); setProblem(null); },
    inputProps: {
      // A text input keeps whatever was typed on screen, so an invalid draft stays visible beside its error (a number input would blank it).
      inputMode: "decimal" as const, value: draft ?? String(value), "aria-invalid": shown ? true : undefined,
      onChange: (event: { target: { value: string } }) => { setDraft(event.target.value); setProblem(null); onEdit?.(); },
      onBlur: () => { void commit(); },
      onKeyDown: (event: { key: string }) => { if (event.key === "Enter") void commit(); },
    },
  };
}

/** The text twin of `useNumberField`: `check` returns a sentence for an unacceptable draft. The saved value is the trimmed draft. */
export function useTextField({ value, check, onCommit, error, onEdit }: { value: string; check?: (text: string) => string | null; onCommit: (value: string) => Promise<void> } & FieldFeedback) {
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const committing = useRef(false);
  async function commit() {
    if (draft === null || committing.current) return;
    const text = draft.trim();
    const refusal = check?.(text) ?? null;
    if (refusal) { setProblem(refusal); return; }
    if (text === value) { setDraft(null); return; }
    committing.current = true;
    try { await onCommit(text); setDraft(null); } catch { /* shown by the page at this field */ } finally { committing.current = false; }
  }
  const shown = problem ?? error ?? null;
  return {
    error: shown,
    inputProps: {
      value: draft ?? value, "aria-invalid": shown ? true : undefined,
      onChange: (event: { target: { value: string } }) => { setDraft(event.target.value); setProblem(null); onEdit?.(); },
      onBlur: () => { void commit(); },
      onKeyDown: (event: { key: string }) => { if (event.key === "Enter") void commit(); },
    },
  };
}

/** A number setting as a row. `settingKey` ties the control to its setting for the page's key-to-control table. */
export function NumberRow({ settingKey, label, description, value, fallback, min, max, step = 1, onCommit, onReset, error, onEdit }: {
  settingKey: string; label: string; description?: ReactNode; value: number | string; fallback?: number | string; min: number; max: number; step?: number;
  onCommit: (value: number) => Promise<void>; onReset?: () => void;
} & FieldFeedback) {
  const errorId = useId();
  const field = useNumberField({ value, min, max, step, onCommit, error, onEdit });
  return <Row label={label} description={description} error={field.error} errorId={errorId}>
    {onReset && Number(value) !== Number(fallback) && <ResetButton label={label} onReset={() => { field.discard(); onReset(); }} />}
    <Input data-setting={settingKey} aria-label={label} aria-describedby={field.error ? errorId : undefined} className="w-24" {...field.inputProps} />
  </Row>;
}

/** A number input with its own label, hint and error, for the machine block. `action` sits beside the input. */
export function NumberField({ settingKey, label, ariaLabel, hint, value, min, max, onCommit, action, error, onEdit }: {
  settingKey: string; label: string; ariaLabel: string; hint: ReactNode; value: number | string; min: number; max: number;
  onCommit: (value: number) => Promise<void>; action?: ReactNode;
} & FieldFeedback) {
  const id = useId(), errorId = `${id}-error`;
  const field = useNumberField({ value, min, max, onCommit, error, onEdit });
  return <Field label={label} htmlFor={id} hint={hint} error={field.error} errorId={errorId}>
    <Input id={id} data-setting={settingKey} aria-label={ariaLabel} aria-describedby={field.error ? errorId : undefined} className="w-28 max-w-full" {...field.inputProps} />
    {action}
  </Field>;
}

export function TextField({ settingKey, label, ariaLabel, hint, value, check, onCommit, error, onEdit }: {
  settingKey: string; label: string; ariaLabel: string; hint: ReactNode; value: string; check?: (text: string) => string | null; onCommit: (value: string) => Promise<void>;
} & FieldFeedback) {
  const id = useId(), errorId = `${id}-error`;
  const field = useTextField({ value, check, onCommit, error, onEdit });
  return <Field label={label} htmlFor={id} hint={hint} error={field.error} errorId={errorId}>
    <Input id={id} data-setting={settingKey} aria-label={ariaLabel} aria-describedby={field.error ? errorId : undefined} className="w-full min-w-0" {...field.inputProps} />
  </Field>;
}

export function Choice({ settingKey, label, value, fallback, options, onChange }: { settingKey: string; label: string; value: string; fallback: string; options: [string, string][]; onChange: (value: string | null) => void }) {
  return <>
    {value !== fallback && <ResetButton label={label} onReset={() => onChange(null)} />}
    <Select value={value} onValueChange={onChange}><SelectTrigger data-setting={settingKey} aria-label={label} className="w-56 max-w-full"><SelectValue /></SelectTrigger>
      <SelectContent>{options.map(([option, text]) => <SelectItem key={option} value={option}>{text}</SelectItem>)}</SelectContent></Select>
  </>;
}
