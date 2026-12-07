import { useEffect, useState } from "react";
import { useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { rpcContract } from "./server";
import { cloudFamilies, effortFor, localModelIdentity, localProvider, newestCloudModel } from "./model-families";
import { requestedEffort, strength } from "./selection-values";
import { Input } from "./components/ui/input";
import { SettingsSection, SettingsWithControl } from "./components/ui/settings-section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";

type Snapshot = z.output<typeof rpcContract["strength.settings.read"]["output"]>;
type Cell = Snapshot["rows"][number];
const providers = ["claude-code", "codex", "antigravity", localProvider] as const;
const inherited = ":inherit";

export function StrengthSettings({ projectId }: { projectId: string }) {
  const [scope, setScope] = useState("host");
  return <SettingsSection title="Staffing strength table" bodyClassName="space-y-4">
    <SettingsWithControl label="Catalog scope">
      <Select value={scope} onValueChange={setScope}>
        <SelectTrigger aria-label="Strength catalog scope"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="host">Host</SelectItem><SelectItem value="project">Project</SelectItem>
        </SelectContent>
      </Select>
    </SettingsWithControl>
    <StrengthCells key={scope + projectId} projectId={scope === "project" ? projectId : undefined} />
  </SettingsSection>;
}

function StrengthCells({ projectId }: { projectId?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [resolved, setResolved] = useState<Record<string, string>>({});
  const scope = projectId ?? "";
  const args = projectId ? { projectId } : {};
  useEffect(() => {
    let alive = true;
    rpc.call("strength.settings.read", args).then(value => {
      if (alive) setSnapshot(value);
    }, error => { if (alive) setStatus(String(error)); });
    return () => { alive = false; };
  }, [rpc, projectId]);

  useEffect(() => {
    if (!snapshot?.rows.length) return;
    let alive = true;
    const active = new Set(snapshot.rows.map(row => row.providerId));
    void Promise.all([...active].map(async providerId => {
      const inventory = await Promise.resolve().then(() => sdk.providers.models({
        providerId, ...(projectId ? { projectId } : {}),
      })).catch(() => null);
      return snapshot.rows.filter(row => row.providerId === providerId).map(row => {
        const models = inventory?.models ?? [];
        const entries = providerId === localProvider
          ? models.filter(model => row.familyKey.split(",").some(key => key.trim() === localModelIdentity(model.id)?.familyKey))
          : [newestCloudModel(providerId, row.familyKey, models)].filter(model => model !== null);
        const description = entries.map(model => {
          const mappings = requestedEffort.options.map(requested => {
            const actual = effortFor(model, requested);
            return actual ? `${requested} → ${actual}` : null;
          }).filter(Boolean);
          return `${model.displayName || model.id}${mappings.length ? ` (${mappings.join(", ")})` : ""}`;
        }).join("; ");
        return [`${row.strength}:${providerId}`, description || "Live model unavailable"] as const;
      });
    })).then(results => { if (alive) setResolved(Object.fromEntries(results.flat())); });
    return () => { alive = false; };
  }, [sdk, projectId, snapshot]);

  async function save(cell: Pick<Cell, "strength" | "providerId">, familyKey: string | null) {
    if (!snapshot || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const result = await rpc.call("strength.settings.write", { ...args, ...cell, familyKey, expectedRevision: snapshot.revision });
      setSnapshot(await rpc.call("strength.settings.read", args));
      setStatus(result.status === "saved" ? "Saved" : "The catalog changed. Review the refreshed settings and try again.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  }

  return <>
    {status && <p role="status" className="text-xs text-muted-foreground">{status}</p>}
    {snapshot && strength.options.map(level => <fieldset key={level} className="space-y-2">
      <legend className="text-sm font-medium capitalize">{level}</legend>
      {providers.map(providerId => {
        const label = `${level} ${providerId}`;
        const cell = snapshot.rows.find(row => row.strength === level && row.providerId === providerId);
        const value = cell?.scope === scope ? cell.familyKey : "";
        const fallback = cell?.scope !== scope ? cell?.familyKey : undefined;
        const description = [fallback ? `Inherited: ${fallback}` : "", cell ? resolved[`${level}:${providerId}`] : ""]
          .filter(Boolean).join(" · ");
        return <SettingsWithControl key={providerId} label={providerId} description={description || undefined}>
          {providerId === localProvider ? <LocalCell key={value} label={label} value={value}
            saving={saving} onSave={family => void save({ strength: level, providerId }, family)} /> :
            <Select value={value || inherited} onValueChange={choice =>
              void save({ strength: level, providerId }, choice === inherited ? null : choice)} disabled={saving}>
              <SelectTrigger aria-label={label} className="h-8 @min-[36rem]/settings:w-56"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={inherited}>{projectId ? "Inherit" : "Unset"}</SelectItem>
                {cloudFamilies[providerId].map(family => <SelectItem key={family} value={family}>{family}</SelectItem>)}
              </SelectContent>
            </Select>}
        </SettingsWithControl>;
      })}
    </fieldset>)}
  </>;
}

function LocalCell({ label, value, saving, onSave }: {
  label: string; value: string; saving: boolean; onSave: (value: string | null) => void;
}) {
  const [draft, setDraft] = useState(value);
  return <Input aria-label={label} value={draft} maxLength={1280} placeholder="Local families, separated by commas" disabled={saving}
    className="h-8 @min-[36rem]/settings:w-56"
    onChange={event => setDraft(event.target.value)}
    onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
    onBlur={() => { if (draft.trim() !== value) onSave(draft.trim() || null); }} />;
}
