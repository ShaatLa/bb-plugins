import { useId, useState, type SyntheticEvent } from "react";
import { useOrderClock, useTasksQuery, useTasksRpc } from "../shell/data.js";
import { SaveIndicator, SwitchRow, useSaveStatus } from "./settings-card.js";

const PR_SWITCHES = [
  { key: "prEvents", label: "PR lifecycle messages", hint: "Message the working session about its pull request.",
    details: "Message the task's working session about its pull request: CI results, merge-queue removal, the merge and the first successful post-merge run." },
] as const;
type PrKey = (typeof PR_SWITCHES)[number]["key"];

// The block sits inside the Git card but is not part of its form: the card must not see focus or pointer events from here,
// so moving from a Git field to a switch below counts as leaving the card, and a Git save never waits on this block.
const apart = (event: SyntheticEvent) => event.stopPropagation();

/**
 * One per-project key, read and written one at a time through `config.get`/`config.set`; stored as "on" or "off".
 * It keeps its own query and save status, shown under its heading, so a failure here never shows as a Git failure.
 */
export function PrMessages({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const stamp = useOrderClock();
  const save = useSaveStatus();
  const heading = useId();
  const query = useTasksQuery((client) => { const readAt = stamp(); return client.call("config.get", { projectId }).then((data) => ({ ...data, readAt })); }, ["projects:changed"], [projectId]);
  // Acknowledged values win over every read that started before the write, including one that fails.
  const [acknowledged, setAcknowledged] = useState<Partial<Record<PrKey, { value: unknown; at: number }>>>({});
  const value = (key: PrKey) => {
    const ack = acknowledged[key];
    return ack && ack.at > (query.data?.readAt ?? 0) ? ack.value : query.data?.values[key];
  };
  const [busy, setBusy] = useState(false);
  const retry = (key: PrKey, on: boolean) => { void write(key, on); };
  const write = async (key: PrKey, on: boolean) => {
    setBusy(true);
    await save.track(async () => {
      const result = await rpc.call("config.set", { projectId, key, value: on ? "on" : "off" });
      const at = stamp();
      setAcknowledged((current) => ({ ...current, [key]: { value: result.value, at } }));
      await query.refresh();
    }, () => retry(key, on), key);
    setBusy(false);
  };
  return (
    <div role="group" aria-labelledby={heading} className="space-y-3 border-t border-border pt-4" onFocus={apart} onBlur={apart} onPointerDown={apart}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={heading} className="text-sm font-medium">Pull request messages</h4>
        <SaveIndicator status={save.status} testId="pr-save-status" />
      </div>
      {PR_SWITCHES.map(({ key, label, hint, details }) => (
        <SwitchRow key={key} label={label} hint={hint} details={details} disabled={busy || !query.data}
          checked={value(key) === "on"} onChange={(on) => void write(key, on)} />
      ))}
      {query.error && !query.data ? <p role="alert" className="text-xs text-destructive">{query.error}</p> : null}
    </div>
  );
}
