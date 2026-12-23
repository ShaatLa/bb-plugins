import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { experimental_useRpcMutation as useMutation, experimental_useRpcQuery as useQuery, useSettings } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract";
import { REFERENCE_MODELS, SETTINGS, type SettingKey } from "../settings";
import { fmtPlan, providerName } from "./format";
import { parseSizes, priceJump, type Account, planKey } from "./pool";
import { useT, type T } from "./i18n";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { SettingsSection, SettingsWithControl } from "./ui/settings-section";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

type Value = string | number | boolean;
const GROUPS = [
  { id: "general", keys: ["language", "defaultGrouping"] },
  { id: "limits", keys: ["heavyTargetPercent", "heavyModels"] },
  { id: "longSessions", keys: ["contextWatchTokens", "alertRecipient", "alertTarget", "alertContextTokens", "alertActiveMinutes"] },
  { id: "savings", keys: ["referenceModel", "priceOverrides"] },
  { id: "data", keys: ["includeOutsideBb", "rawRetentionDays", "rollupRetentionDays"] },
] as const satisfies readonly { id: string; keys: readonly SettingKey[] }[];

/** One setting, saved on its own through `config.set` (selects and switches at once, text fields on blur). */
type Option = { value: string; label: string };
function Field({ k, value, save, options }: { k: SettingKey; value: Value | undefined; save: (k: SettingKey, v: Value) => Promise<boolean>; options?: Option[] }) {
  const t = useT();
  const def = SETTINGS[k];
  const shown = value ?? def.default;
  const [draft, setDraft] = useState(String(shown));
  useEffect(() => setDraft(String(shown)), [shown]);
  const label = t(`cfg.${k}.label`), hint = t(`cfg.${k}.hint`);
  const commit = () => {
    if (draft === String(shown)) return;
    // A cleared number is not a zero: turning a threshold or a target off takes an explicit 0.
    if (def.type === "number" && !draft.trim()) return setDraft(String(shown));
    const next = def.type === "number" ? Number(draft) : draft;
    void save(k, next).then((ok) => { if (!ok) setDraft(String(shown)); });
  };
  let control;
  if (def.type === "boolean") control = <Switch aria-label={label} checked={Boolean(shown)} onCheckedChange={(v) => void save(k, v)} />;
  // The on/off switch, stored as `owner` or `off`; `alertTarget` says who is told.
  else if (k === "alertRecipient") control = <Switch aria-label={label} checked={shown === "owner"} onCheckedChange={(v) => void save(k, v ? "owner" : "off")} />;
  else if (options || def.type === "select") {
    // Option names follow the interface language where we have them; otherwise the declared labels.
    const labels: Record<string, string> = k === "defaultGrouping" ? { provider: t("by.provider"), model: t("by.model") }
      : k === "alertTarget" ? { owner: t("cfg.alertTarget.owner"), manager: t("cfg.alertTarget.manager") }
      : "experimental_optionLabels" in def ? def.experimental_optionLabels : {};
    const list: Option[] = options ?? ("options" in def ? def.options.map((o) => ({ value: o, label: labels[o] ?? o })) : []);
    // The saved value stays selectable even when the current list no longer offers it.
    if (!list.some((o) => o.value === String(shown))) list.unshift({ value: String(shown), label: String(shown) });
    control = (
      <Select value={String(shown)} onValueChange={(v) => void save(k, v)}>
        <SelectTrigger aria-label={label} className="h-7 w-64"><SelectValue /></SelectTrigger>
        <SelectContent>{list.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
      </Select>
    );
  } else if ("experimental_multiline" in def) {
    control = <Textarea aria-label={label} rows={4} className="font-mono text-xs" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} />;
  } else {
    control = (
      <Input aria-label={label} type={def.type === "number" ? "number" : "text"} className={def.type === "number" ? "h-7 w-32 text-right tabular-nums" : "h-7 w-72"}
        value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
    );
  }
  return <SettingsWithControl label={label} description={hint || undefined} controlPlacement={"experimental_multiline" in def ? "below" : "inline"}>{control}</SettingsWithControl>;
}

/** The plugin's settings in groups, in bb's settings style; they replace the flat list bb draws for native fields. */
export function Configuration() {
  const t = useT();
  const { values } = useSettings();
  const set = useMutation({ contract: rpcContract, method: "config.set" });
  // Reference models come from bb's providers (priced ones only); the built-in list covers the wait and failures.
  const models = useQuery({ contract: rpcContract, method: "config.options", input: {} }).data?.referenceModels;
  const referenceOptions: Option[] = models
    ? models.map((m) => ({ value: m.model, label: m.provider ? `${providerName(m.provider, t)} · ${m.label}` : m.label }))
    : REFERENCE_MODELS.map((m) => ({ value: m, label: m }));
  const save = (key: SettingKey, value: Value) =>
    set.mutate({ key, value }).then(() => true, (e) => { toast.error(e instanceof Error ? e.message : String(e)); return false; });
  return (
    <div className="space-y-6">
      {GROUPS.map((g) => [
        <SettingsSection key={g.id} title={t(`cfg.group.${g.id}`)} bodyClassName="space-y-5">
          {g.keys.map((k) => <Field key={k} k={k} value={values?.[k]} save={save} options={k === "referenceModel" ? referenceOptions : undefined} />)}
        </SettingsSection>,
        g.id === "limits" && (
          <PlanSizes key="pools" value={String(values?.planMultipliers ?? "")} save={(v) => save("planMultipliers", v)}>
            <Field k="poolAccounts" value={values?.poolAccounts} save={save} />
          </PlanSizes>
        ),
      ])}
    </div>
  );
}

/** One plan's size; saved on blur or Enter, an empty field removes it. */
function SizeField({ label, description, value, reported, onSave }: { label: string; description: string; value: number | undefined; reported: number | null; onSave: (v: number | null) => Promise<boolean> }) {
  const t = useT();
  const shown = reported ?? value;
  const [draft, setDraft] = useState(shown === undefined ? "" : String(shown));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { setDraft(shown === undefined ? "" : String(shown)); setInvalid(false); }, [shown]);
  const commit = (input: HTMLInputElement) => {
    const n = draft.trim() === "" ? null : Number(draft);
    // A number field holding something unreadable reports an empty value, which would remove the size.
    if (input.validity.badInput || n !== null && !(n > 0 && Number.isFinite(n))) return setInvalid(true);
    setInvalid(false);
    if (n === (value ?? null)) return;
    void onSave(n).then((ok) => { if (!ok) setDraft(value === undefined ? "" : String(value)); });
  };
  return (
    <>
      <SettingsWithControl label={label} description={reported !== null ? `${description} · ${t("cfg.planSizes.reported")}` : description} controlPlacement="trailing">
        <Input aria-label={label} aria-invalid={invalid || undefined} type="number" min={1} step="any" placeholder="—" disabled={reported !== null} className="h-7 w-24 text-right tabular-nums"
          value={draft} onChange={(e) => { setDraft(e.target.value); setInvalid(false); }} onBlur={(e) => commit(e.currentTarget)} onKeyDown={(e) => { if (e.key === "Enter") commit(e.currentTarget); }} />
      </SettingsWithControl>
      {invalid && <p role="alert" className="text-right text-xs text-destructive">{t("cfg.planSizes.invalid")}</p>}
    </>
  );
}

type SizeAlert = NonNullable<Account["sizeAlert"]>;

/** Why this size needs a look, under its field, with the button that accepts a changed price as the usual one. */
function SizeNote({ alert, onAccept }: { alert: SizeAlert; onAccept: () => void }) {
  const t = useT();
  const text = (t: T) => {
    if (alert.kind === "unset") return t(alert.fallback ? "cfg.planSizes.fallback" : "cfg.planSizes.unset");
    const { grew, n } = priceJump(alert);
    return t(grew ? "cfg.planSizes.grew" : "cfg.planSizes.shrank", { n });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs text-destructive">
      <span>{text(t)}</span>
      {alert.kind === "changed" && <Button variant="outline" size="sm" className="h-7 text-foreground" onClick={onAccept}>{t("cfg.planSizes.accept")}</Button>}
    </div>
  );
}

/**
 * The plan sizes card: the pool switch (passed in), then one section per provider with an account, one field per
 * plan. Sizes are stored in the `planMultipliers` setting as "plan=size" pairs; pairs for other plans are kept. A
 * subscription that names no plan is keyed by its provider. A pool's triangle links to its section, a card's to its row.
 */
function PlanSizes({ value, save, children }: { value: string; save: (v: string) => Promise<boolean>; children: React.ReactNode }) {
  const t = useT();
  const accounts = useQuery({ contract: rpcContract, method: "limits", input: {} }).data?.accounts ?? [];
  const accept = useMutation({ contract: rpcContract, method: "plan.accept" });
  const sizes = parseSizes(value);
  const byProvider = new Map<string, typeof accounts>();
  for (const a of accounts) byProvider.set(a.providerId, [...(byProvider.get(a.providerId) ?? []), a]);
  // The link that brought the user here is followed once, when its section has been drawn.
  const followed = useRef(false);
  const loaded = byProvider.size > 0;
  useEffect(() => {
    if (!loaded || followed.current) return;
    followed.current = true;
    const id = window.location.hash.slice(1);
    const section = id.startsWith("plan-size-") ? document.getElementById(id) : null;
    (section?.querySelector("[data-plan-alert]") ?? section)?.scrollIntoView({ block: "center" });
  }, [loaded]);
  const set = (key: string, size: number | null) => {
    const next = new Map(sizes);
    if (size === null) next.delete(key); else next.set(key, size);
    return save([...next].map(([k, v]) => `${k}=${v}`).join(", "));
  };
  const onAccept = (providerId: string) => accept.mutate({ providerId }).catch((e) => toast.error(e instanceof Error ? e.message : String(e)));
  return (
    <SettingsSection title={t("cfg.group.planSizes")} bodyClassName="space-y-5">
      {children}
      <p className="text-xs text-muted-foreground">{t("cfg.planSizes.description")}</p>
      {[...byProvider].map(([providerId, list]) => {
        // One field per plan: two subscriptions on the same plan share its size.
        const plans = new Map<string, { label: string; named: boolean; emails: string[]; reported: number | null; alert: SizeAlert | null }>();
        for (const a of list) {
          const key = planKey(a);
          const p = plans.get(key) ?? { label: a.plan ? fmtPlan(a.plan) : providerName(providerId, t), named: !!(a.planId ?? a.plan), emails: [], reported: a.multiplier ?? null, alert: null };
          p.emails.push(a.label);
          if (a.sizeAlert && p.alert?.kind !== "unset") p.alert = a.sizeAlert;
          plans.set(key, p);
        }
        // A lone subscription without a plan goes by the provider's name already.
        const titled = plans.size > 1 || [...plans.values()][0]!.named;
        return (
          <div key={providerId} id={`plan-size-${providerId}`} className="space-y-3 border-t border-border pt-4">
            {titled && <h3 className="text-xs font-medium text-muted-foreground">{providerName(providerId, t)}</h3>}
            {[...plans].map(([key, p]) => (
              <div key={key} id={`plan-size-${providerId}:${key}`} className="space-y-2" data-plan-alert={p.alert?.kind}>
                <SizeField label={p.label} description={p.named ? p.emails.join(", ") : t("cfg.planSizes.times")} value={sizes.get(key)} reported={p.reported} onSave={(v) => set(key, v)} />
                {p.alert && <SizeNote alert={p.alert} onAccept={() => void onAccept(providerId)} />}
              </div>
            ))}
          </div>
        );
      })}
    </SettingsSection>
  );
}

/**
 * Hides bb's own flat "Configuration" list for these settings while the grouped one is shown; the native fields
 * stay, so `bb plugin config` keeps working. The same approach as the CI Dashboard plugin.
 */
export function useHideNativeSettings() {
  useEffect(() => {
    const labels = Object.values(SETTINGS).map((s) => s.label);
    const previous = new Map<HTMLElement, { hidden: boolean; display: string }>();
    const sync = () => {
      // Our own grouped fields are skipped, so only bb's native list is found.
      const fields = labels.map((label) => Array.from(document.querySelectorAll<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`)).find((f) => !f.closest("[data-tokenomos-settings]")))
        .filter((f): f is HTMLElement => !!f);
      if (fields.length < 2) return;
      let parent = fields[0]!.parentElement;
      while (parent && !fields.every((f) => parent!.contains(f))) parent = parent.parentElement;
      if (!parent || parent === document.body || parent.querySelector("[data-tokenomos-settings]")) return;
      // Hide the host card around the list too (its border and grey fill): only wrappers that hold nothing else.
      while (parent.parentElement && parent.parentElement !== document.body && parent.parentElement.children.length === 1) parent = parent.parentElement;
      // The host's section heading sits just before the list or its wrapper (bb nests it in a header row); no higher,
      // so an unrelated section's heading is never reached;
      // found by place, not by its text, so a localized heading is hidden too.
      let heading: HTMLElement | undefined;
      for (let n: HTMLElement | null = parent, i = 0; n && n !== document.body && !heading && i < 2; n = n.parentElement, i++) {
        const prev = n.previousElementSibling, sel = 'h2, h3, [role="heading"]';
        const found = prev instanceof HTMLElement ? (prev.matches(sel) ? prev : prev.querySelector<HTMLElement>(sel)) : null;
        if (found && !found.closest("[data-tokenomos-settings]")) heading = found;
      }
      for (const el of [parent, heading].filter((n): n is HTMLElement => !!n)) {
        if (!previous.has(el)) previous.set(el, { hidden: el.hidden, display: el.style.display });
        el.hidden = true; el.style.display = "none";
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); previous.forEach((v, el) => { el.hidden = v.hidden; el.style.display = v.display; }); };
  }, []);
}
