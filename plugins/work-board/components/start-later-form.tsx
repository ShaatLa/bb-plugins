import { useState } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker } from "@get-bb/plugin-sdk/app";
import { PRESET_PERMISSION_MODES, type PresetPermissionMode } from "../shared/contract";
import { Button } from "@/components/ui/button";

/** The agent Work Board spawns as the lead of a card, in a project without Spawn Gate. */
export interface StartLaterValue { brief: string; providerId: string; model: string; reasoningLevel: string; serviceTier?: string; permissionMode: PresetPermissionMode }
export const BLANK_START: StartLaterValue = { brief: "", providerId: "", model: "", reasoningLevel: "medium", permissionMode: "auto" };
const PERMISSION_LABELS: Record<PresetPermissionMode, string> = { "accept-edits": "Accept Edits", auto: "Approve for me", full: "Full Access" };
/** Whether the form names what is launched. */
export const hasLaunch = (value: StartLaterValue) => value.providerId !== "" && value.model !== "";

/** The RPC input for the form: a lead of the chosen agent. */
export function launchOf(value: StartLaterValue) {
  return {
    kind: "agent" as const, lead: true as const, providerId: value.providerId, model: value.model, permissionMode: value.permissionMode,
    ...(value.reasoningLevel ? { reasoningLevel: value.reasoningLevel } : {}), ...(value.serviceTier ? { serviceTier: value.serviceTier } : {}), ...(value.brief.trim() ? { brief: value.brief } : {}),
  };
}
/** Every field fills the card and may shrink below its content, so nothing runs past the side panel's edge. */
const FIELD = "h-7 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-xs focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50";

/** The model form of Start lead: a provider, model and options from the host's picker, the permissions and an optional brief. */
export function StartLaterForm({ value, onChange, disabled }: { value: StartLaterValue; onChange: (value: StartLaterValue) => void; disabled?: boolean }) {
  // The brief stays behind "+ Brief" unless the start already has one.
  const [briefOpen, setBriefOpen] = useState(value.brief !== "");
  const set = (patch: Partial<StartLaterValue>) => onChange({ ...value, ...patch });
  return (
    <div className="grid w-full min-w-0 gap-2 text-xs" data-start-later>
      <ProviderModelPicker
        value={{ providerId: value.providerId, model: value.model, reasoningLevel: value.reasoningLevel, ...(value.serviceTier ? { serviceTier: value.serviceTier } : {}) }}
        onChange={(picked) => set({ providerId: picked.providerId, model: picked.model, reasoningLevel: picked.reasoningLevel, ...(picked.serviceTier ? { serviceTier: picked.serviceTier } : { serviceTier: "" }) })}
        disabled={disabled} className="h-7 w-full min-w-0 max-w-full" />
      <select aria-label="Permission mode" className={FIELD} value={value.permissionMode} disabled={disabled} onChange={(event) => set({ permissionMode: event.target.value as PresetPermissionMode })}>
        {PRESET_PERMISSION_MODES.map((mode) => <option key={mode} value={mode}>{PERMISSION_LABELS[mode]}</option>)}
      </select>
      {briefOpen ? (
        <textarea aria-label="Brief" className="min-h-14 w-full min-w-0 rounded-md border border-input bg-transparent px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring" value={value.brief} disabled={disabled} onChange={(event) => set({ brief: event.target.value })} />
      ) : (
        <Button type="button" size="sm" variant="ghost" className="h-6 justify-start px-1 text-xs text-muted-foreground" disabled={disabled} onClick={() => setBriefOpen(true)}>+ Brief</Button>
      )}
    </div>
  );
}
