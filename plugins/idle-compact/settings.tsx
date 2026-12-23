// Each project's own metric and token number. The global values are the plugin's native settings.
import { useEffect, useRef, useState } from "react";
import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { Metric, ProjectRow, rpcContract } from "./server";

const metricNames: Record<Metric, string> = { percent: "Window share", tokens: "Tokens" };
const control = "rounded-md border border-border bg-background px-2 py-1 text-sm";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function ProjectSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<ProjectRow[]>();
  const [error, setError] = useState("");
  useEffect(() => { rpc.call("projects.list", {}).then(({ items }) => setRows(items), cause => setError(message(cause))); }, []);
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!rows) return <p className="text-sm text-muted-foreground">Loading…</p>;
  return <div className="divide-y divide-border">{rows.map(row => <Row key={row.id} initial={row} />)}</div>;
}

function Row({ initial }: { initial: ProjectRow }) {
  const rpc = useRpc<typeof rpcContract>();
  const global = useSettings().values;
  const [metric, setMetric] = useState(initial.metric);
  const [saved, setSaved] = useState(initial.thresholdTokens);
  const [draft, setDraft] = useState(initial.thresholdTokens?.toString() ?? "");
  // Separate, so a metric save does not clear the error on a token draft that is still wrong.
  const [metricError, setMetricError] = useState("");
  const [tokensError, setTokensError] = useState("");
  // The token number last sent, so reverting an edit while its save is in flight is sent too.
  const requested = useRef<number | null | undefined>(initial.thresholdTokens ?? null);

  async function saveMetric(value: Metric | null) {
    setMetricError("");
    try {
      const result = await rpc.call("config.set", { projectId: initial.id, key: "metric", value });
      setMetric(result.metric ?? undefined);
    } catch (cause) { setMetricError(message(cause)); }
  }
  async function saveTokens() {
    const text = draft.trim(), value = text ? Number(text) : null;
    if (value !== null && !(/^\d+$/.test(text) && Number.isSafeInteger(value) && value > 0)) return setTokensError("Enter a whole number of tokens above 0");
    setTokensError("");
    if (value === requested.current) return;
    requested.current = value;
    try {
      const result = await rpc.call("config.set", { projectId: initial.id, key: "thresholdTokens", value });
      setSaved(result.thresholdTokens ?? undefined);
    } catch (cause) { requested.current = undefined; setTokensError(message(cause)); }
  }

  const own = metric !== undefined || saved !== undefined;
  const globalMetric = global && metricNames[global.metric as Metric];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2">
      <div className="min-w-0">
        <div className="text-sm font-medium">{initial.name}</div>
        <div className="text-xs text-muted-foreground">{own ? "Own value" : "Uses the global values"}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={`Metric for ${initial.name}`} className={control} value={metric ?? ""} onChange={event => void saveMetric((event.target.value || null) as Metric | null)}>
          <option value="">{globalMetric ? `Global (${globalMetric})` : "Global"}</option>
          {Object.entries(metricNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select>
        <input aria-label={`Tokens for ${initial.name}`} aria-invalid={!!tokensError} className={`${control} w-32`} inputMode="numeric" placeholder={String(global?.thresholdTokens ?? "")}
          value={draft} onChange={event => setDraft(event.target.value)} onBlur={() => void saveTokens()} onKeyDown={event => { if (event.key === "Enter") void saveTokens(); }} />
      </div>
      {[metricError, tokensError].map(text => text && <p key={text} role="alert" className="w-full text-right text-xs text-destructive">{text}</p>)}
    </div>
  );
}
