import { useEffect, useId, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type { Part, PreviewOptions, PreviewResult } from "./preview";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";
import { Textarea } from "./components/ui/textarea";

const control = "w-full @min-[36rem]/settings:w-80";
const defaultArguments = "--card\n{card}\n--role\n{role}";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function Pick({ label, value, choices, onChange }: { label: string; value: string; choices: string[]; onChange: (value: string) => void }) {
  return <Select value={value} onValueChange={onChange}>
    <SelectTrigger aria-label={label} className={`h-8 text-xs ${control}`}><SelectValue /></SelectTrigger>
    <SelectContent>{choices.map(choice => <SelectItem key={choice} value={choice}>{choice}</SelectItem>)}</SelectContent>
  </Select>;
}

/** The card field with the open cards suggested under it. Any typed key works. */
function CardField({ value, cards, onChange }: { value: string; cards: PreviewOptions["cards"]; onChange: (value: string) => void }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const typed = value.trim().toLowerCase();
  const matches = cards.map(card => `${card.key} · ${card.title}`).filter(card => card.toLowerCase().includes(typed));
  const shown = open && matches.length > 0;
  // Focusing the input opens the list, so close it after the focus.
  const close = () => { input.current?.focus(); setOpen(false); };
  return <div className={`relative ${control}`}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key === "Escape") return close();
      // Enter in the input submits the form.
      if (event.key === "Enter" && event.target === input.current) return setOpen(false);
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      if (!shown) return setOpen(true);
      const items = [input.current!, ...list.current!.querySelectorAll<HTMLElement>("[role=option]")];
      items[items.indexOf(event.target as HTMLElement) + step]?.focus();
    }}>
    <Input ref={input} aria-label="Card" role="combobox" aria-autocomplete="list" aria-expanded={shown} aria-controls={shown ? id : undefined}
      className="h-8 text-xs" value={value} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
      onChange={event => { setOpen(true); onChange(event.target.value); }} />
    {shown && <div ref={list} id={id} role="listbox" aria-label="Open cards" onMouseDown={event => event.preventDefault()}
      className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md">
      {matches.map(card => <Button key={card} type="button" variant="ghost" size="sm" role="option" aria-selected={false} tabIndex={-1}
        className="h-auto w-full justify-start whitespace-normal px-2 py-1.5 text-left font-normal"
        onClick={() => { onChange(card); close(); }}>{card}</Button>)}
    </div>}
  </div>;
}

export function ResultPart({ title, part, open }: { title: string; part: Part; open?: boolean }) {
  if ("note" in part) return <section aria-label={title} className="rounded-lg border border-border px-3.5 py-2.5">
    <h3 className="text-sm font-medium">{title}</h3>
    <p className="mt-0.5 break-words text-xs text-muted-foreground">{part.note}</p>
  </section>;
  return <section aria-label={title}>
    <details className="group rounded-lg border border-border bg-card" open={open}>
      <summary className="grid cursor-pointer list-none grid-cols-[1fr_auto_auto] items-center gap-x-3 gap-y-0.5 px-3.5 py-2.5 [&::-webkit-details-marker]:hidden">
        <h3 className="text-sm font-medium">{title}</h3>
        <span className="text-xs tabular-nums text-muted-foreground">{part.summary ?? `${part.text.length.toLocaleString("en-US")} characters`}</span>
        <Icon name="ChevronRight" className="size-4 text-muted-foreground group-open:rotate-90" />
        <span className="col-span-full break-words text-xs text-muted-foreground">{part.source}</span>
      </summary>
      <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-b-lg border-t border-border bg-muted/40 px-3.5 py-3 font-mono text-xs">{part.text}</pre>
    </details>
  </section>;
}

export function BriefPreview({ projectId, method, tiers }: { projectId: string; method: "script" | "instruction" | "card"; tiers: string[] }) {
  const rpc = useRpc<typeof rpcContract>();
  const [options, setOptions] = useState<PreviewOptions | null>(null);
  const [form, setForm] = useState({ card: "", role: "", tier: "", effort: "medium", task: "", reason: "", script: defaultArguments, parent: "" });
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [busy, setBusy] = useState(false);
  // An answer to a request that an edit has overtaken is ignored.
  const current = useRef(0);
  useEffect(() => {
    let active = true;
    rpc.call("preview.options", { projectId }).then(
      value => { if (active) setOptions(value); },
      // Both lists are only suggestions, so typed values still preview.
      failure => { if (active) { setOptions({ cards: [], roles: [], bundledBuilder: false }); setListError(`Could not list cards and roles: ${message(failure)}`); } },
    );
    return () => { active = false; };
  }, [rpc, projectId]);
  const update = (patch: Partial<typeof form>) => {
    current.current++;
    setForm(value => ({ ...value, ...patch }));
    setResult(null);
    setError("");
    setBusy(false);
  };
  const role = form.role || (options?.roles.includes("impl") ? "impl" : options?.roles[0]) || "";
  const tier = form.tier || tiers[0] || "";
  const customScript = method === "script" && options?.bundledBuilder === false;

  const show = () => {
    // The suggestions read "KEY · title"; only the key goes to the launch.
    const card = form.card.trim().split(/[\s·]/, 1)[0]!;
    const args = customScript
      // Every line is one argument, an empty one too; a final newline is not.
      ? (form.script ? form.script.replace(/\n$/, "").split("\n") : []).map(line => line.replaceAll("{card}", () => card).replaceAll("{role}", () => role))
      : method === "card"
        ? [...(card ? ["--card", card] : []), "--role", role, "--tier", tier, "--effort", form.effort.trim(), `--task=${form.task}`,
          ...(form.reason.trim() ? [`--reason=${form.reason}`] : [])]
        : ["--card", card, "--role", role];
    const parentThreadId = form.parent.trim();
    const request = ++current.current;
    setResult(null);
    setError("");
    setBusy(true);
    rpc.call("preview", { projectId, args, ...(parentThreadId ? { parentThreadId } : {}) }).then(
      value => { if (request === current.current) { setResult(value); setBusy(false); } },
      failure => { if (request === current.current) { setError(`Could not build the preview: ${message(failure)}`); setBusy(false); } },
    );
  };

  return <div className="space-y-2.5">
    <SettingsSection title="Brief preview">
      <form className="space-y-3.5" onSubmit={event => { event.preventDefault(); show(); }}>
        <SettingsWithControl label="Card">
          <CardField value={form.card} cards={options?.cards ?? []} onChange={value => update({ card: value })} />
        </SettingsWithControl>
        <SettingsWithControl label="Role">
          {options?.roles.length
            ? <Pick label="Role" value={role} choices={options.roles} onChange={value => update({ role: value })} />
            : <Input aria-label="Role" className={`h-8 text-xs ${control}`} value={form.role} onChange={event => update({ role: event.target.value })} />}
        </SettingsWithControl>
        {method === "card" && <>
          <SettingsWithControl label="Tier">
            <Pick label="Tier" value={tier} choices={tiers} onChange={value => update({ tier: value })} />
          </SettingsWithControl>
          <SettingsWithControl label="Effort">
            <Input aria-label="Effort" className={`h-8 text-xs ${control}`} value={form.effort} onChange={event => update({ effort: event.target.value })} />
          </SettingsWithControl>
          <SettingsWithControl label="Task" description="The text that the launching session normally writes.">
            <Textarea aria-label="Task" rows={3} className={`text-xs ${control}`} value={form.task} onChange={event => update({ task: event.target.value })} />
          </SettingsWithControl>
          <SettingsWithControl label="Reason" description="Needed only for a tier above the role's default.">
            <Input aria-label="Reason" placeholder="Optional" className={`h-8 text-xs ${control}`} value={form.reason} onChange={event => update({ reason: event.target.value })} />
          </SettingsWithControl>
        </>}
        {customScript && <SettingsWithControl label="Script arguments" description="One argument per line. {card} and {role} take the values above.">
          <Textarea aria-label="Script arguments" rows={6} className={`font-mono text-xs ${control}`} value={form.script} onChange={event => update({ script: event.target.value })} />
        </SettingsWithControl>}
        <SettingsWithControl label="Parent session" description="Leave blank to use the card's lead, or the project manager if there is no lead.">
          <Input aria-label="Parent session" placeholder="Automatic" className={`h-8 text-xs ${control}`} value={form.parent} onChange={event => update({ parent: event.target.value })} />
        </SettingsWithControl>
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={busy || !options}>{busy ? "Building…" : "Show brief"}</Button>
        </div>
      </form>
    </SettingsSection>
    <div aria-live="polite" className="space-y-2.5">
      {busy && <p className="text-xs text-muted-foreground">Building the brief…</p>}
      {listError && <p role="alert" className="text-xs text-destructive">{listError}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result && <>
        {result.refusal && <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-3 text-sm">
          <strong className="block text-destructive">A launch would be refused now</strong>
          <p className="whitespace-pre-wrap break-words">{result.refusal.message}</p>
        </div>}
        {result.parent && <p className="break-words text-xs text-muted-foreground">Parent: {result.parent}</p>}
        <ResultPart title="Project root rules" part={result.root} />
        <ResultPart title="Project skills" part={result.skills} />
        <ResultPart title="Role file" part={result.roleFile} />
        <ResultPart title="Brief" part={result.brief} open />
        <ResultPart title="Spawn Gate instructions" part={result.gate} />
        <p className="text-xs text-muted-foreground">Not shown: bb's own system text and what other plugins add. A real launch also adds an admission line and an attempt marker to the brief.</p>
      </>}
    </div>
  </div>;
}
