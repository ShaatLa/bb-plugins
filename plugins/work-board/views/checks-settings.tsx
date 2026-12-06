import { useEffect, useId } from "react";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "../components/disclosure.js";
import { useThreadNames } from "../components/thread-names.js";
import { formatRelativeTime } from "./activity/time.js";
import { useTasksQuery, useTasksRpc } from "../shell/data.js";
import { RunnerPaths } from "./general-settings.js";
import { InfoButton, SettingsCard, SwitchRow, useSaveStatus, type SaveStatus } from "./settings-card.js";
import { DraftStore, draftStore, useDraftStore } from "./settings-drafts.js";

type Key = "remote" | "branch" | "script" | "args" | "intervalMinutes" | "timeoutSeconds";
const FIELDS: { key: Key; label: string; hint: string }[] = [
  { key: "remote", label: "Repository", hint: "Optional. Defaults to the bb project's Git remote" },
  { key: "branch", label: "Branch", hint: "For example main" },
  { key: "script", label: "Script", hint: "Repository-relative, for example checks/run.py" },
  { key: "args", label: "Arguments", hint: 'JSON array; {manager} becomes the manager thread, for example ["--root","{manager}"]' },
  { key: "intervalMinutes", label: "Interval (minutes)", hint: "1–1440" },
  { key: "timeoutSeconds", label: "Timeout (seconds)", hint: "1–300" },
];
const KEYS = FIELDS.map(({ key }) => key);
const RANGES = { intervalMinutes: [1, 1440], timeoutSeconds: [1, 300] } as const;
const when = (ms: number | null) => (ms === null ? "–" : formatRelativeTime(new Date(ms).toISOString(), Date.now()));

/** One field's text as the patch value, or why it cannot be sent. The server still validates the fields together. */
export function parseField(key: Key, text: string): { value: unknown } | { error: string } {
  const raw = text.trim();
  if (key === "remote") return { value: text || null };
  if (key === "args") {
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) return { value };
    } catch { /* reported below */ }
    return { error: 'Enter a JSON array, for example ["--root","{manager}"].' };
  }
  if (key === "intervalMinutes" || key === "timeoutSeconds") {
    const [min, max] = RANGES[key];
    const number = Number(raw);
    return raw && Number.isInteger(number) && number >= min && number <= max ? { value: number } : { error: `Enter a whole number from ${min} to ${max}.` };
  }
  return { value: raw };
}

type Drafts = Partial<Record<Key, string>>;
type Deps = {
  projectId: string; rpc: ReturnType<typeof useTasksRpc>; refresh: () => Promise<unknown>;
  stored: Record<Key, string> | null;
  /** The stored values the last render showed; a stored value that differs from it is news from the server. */
  seen: Partial<Record<Key, string>>;
};
// A field is changed against what the server holds or will hold: the value the last write sent, else the stored one.
const changed = (drafts: Drafts, deps: Deps, known: Drafts) =>
  KEYS.filter((key) => drafts[key] !== undefined && deps.stored && drafts[key] !== (known[key] ?? deps.stored[key]));

// The script fields depend on each other and change a running check, so a save sends every changed field that parses,
// not only the one just edited; the server validates that patch together and writes all or nothing. A field that does not
// parse stays a draft with its error.
const create = () => new DraftStore<Drafts, Deps>({
  empty: {},
  unsaved: (drafts, deps, known) => changed(drafts, deps, known).length > 0,
  merge: (known, written) => ({ ...known, ...written }),
  // A stored value that moved since it was last seen is the server's word; so is one that has caught up with the write.
  reconcile: (known, deps) => {
    const next = { ...known };
    for (const key of KEYS) {
      const stored = deps.stored?.[key];
      if (stored === undefined) continue;
      if (deps.seen[key] !== undefined && deps.seen[key] !== stored) delete next[key];
      if (next[key] === stored) delete next[key];
      deps.seen[key] = stored;
    }
    return next;
  },
  plan: (drafts, deps, known) => {
    const keys = changed(drafts, deps, known).filter((key) => !("error" in parseField(key, drafts[key]!)));
    return keys.length ? Object.fromEntries(keys.map((key) => [key, drafts[key]])) as Drafts : null;
  },
  send: async (written, deps) => {
    const patch = Object.fromEntries(Object.entries(written).map(([key, text]) => [key, (parseField(key as Key, text) as { value: unknown }).value]));
    await deps.rpc.call("checks.configPatch", { projectId: deps.projectId, patch });
    await Promise.resolve(deps.refresh()).catch(() => undefined);
  },
  settle: (current, written) => Object.fromEntries(Object.entries(current).filter(([key, text]) => written[key as Key] !== text)),
});
export const checksStore = (projectId: string) => draftStore("checks", projectId, create);

/** Owner-only `enabled`: the platform cannot tell the app from an agent, so a change is only recorded and shown here. */
export function ChecksSettings({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const id = useId();
  const query = useTasksQuery((client) => client.call("getChecksStatus", { projectId }), ["projects:changed", "settings:changed"], [projectId]);
  const store = checksStore(projectId);
  const { drafts, failures, saving: writing, saved } = useDraftStore(store);
  const saving = useSaveStatus();
  const { busy, track } = saving;
  const status = query.data;
  const deliveredTo = status?.lastDelivery?.to ?? null;
  const names = useThreadNames(deliveredTo ? [deliveredTo] : []);
  const run = (key: string, action: () => Promise<unknown>, retry?: () => void) => track(async () => { await action(); query.refresh(); }, retry, key);
  const stored = (key: Key) => (key === "args" ? JSON.stringify(status!.config.args) : String(status!.config[key] ?? ""));
  Object.assign(store.deps, { projectId, rpc, refresh: query.refresh });
  store.deps.seen ??= {};
  if (status) {
    store.deps.stored = Object.fromEntries(KEYS.map((key) => [key, stored(key)])) as Record<Key, string>;
    store.reconcile();
  }
  // Fields save as they are edited, even after the view is left: the store keeps its drafts and its write going.
  useEffect(() => { store.attach(); return () => store.leave(); }, [store]);
  const shown = (key: Key) => drafts[key] ?? stored(key);
  const save: SaveStatus = { saving: saving.status.saving + (writing ? 1 : 0), saved: saving.status.saved || saved, failures: { ...saving.status.failures, ...failures } };
  return (
    <SettingsCard title="Repository checks" description="Run the check script on a schedule; failed runs reach the manager." save={save}
      details={<p>Run the repository check script on a schedule. Findings stay in the status below; the manager thread hears only about a failed run (exit code 2 or higher, a timeout or an unreadable root), once per failure episode. Checks fetch from the bb project's Git remote, unless Repository is set. The script path is relative to that checkout.</p>}>
      {query.error && !status ? <p className="text-xs text-destructive">{query.error}</p> : null}
      {status ? (
        <>
          <div className="divide-y divide-border rounded-lg border border-border">
            <div className="space-y-2 px-4 py-3">
              <SwitchRow label="Run repository checks" checked={status.config.enabled}
                disabled={busy || (!status.config.enabled && !status.bbProjectId)}
                onChange={(enabled) => void run("enabled", () => rpc.call("updateChecksEnabled", { projectId, enabled }))}
                hint="Off by default. Findings go to the manager thread."
                details="Findings go to the manager thread chosen in Manager. Enabling follows an owner-only convention and is logged." />
              {status.ownedByOtherTracker ? <p className="text-xs text-amber-600 dark:text-amber-400">Another project linked to this BB project owns the runner.</p> : null}
              {!status.bbProjectId ? <p className="text-xs text-muted-foreground">Link a BB project to enable.</p> : null}
            </div>
            {FIELDS.map(({ key, label, hint }) => {
              const parsed = drafts[key] !== undefined && drafts[key] !== stored(key) ? parseField(key, drafts[key]!) : null;
              const error = parsed && "error" in parsed ? parsed.error : null;
              return (
                <div key={key} className="min-w-0 space-y-1 px-4 py-2 text-xs">
                  <label htmlFor={`${id}-${key}`} className="block font-medium">{label}</label>
                  <input id={`${id}-${key}`} aria-describedby={`${id}-${key}-hint`} aria-invalid={error ? true : undefined}
                    className="block h-8 w-full rounded-md border border-input bg-background px-2 text-sm sm:w-80"
                    value={shown(key)} onBlur={store.flush}
                    onChange={(event) => { const text = event.target.value; store.edit((current) => ({ ...current, [key]: text }), 800); }} />
                  <p id={`${id}-${key}-hint`} className="text-muted-foreground">{hint}</p>
                  {error ? <p role="alert" className="text-destructive">{error}</p> : null}
                </div>
              );
            })}
            {failures.drafts ? (
              <div className="px-4 py-3"><Button size="sm" variant="ghost" className="h-7 px-2.5" onClick={() => store.discard()}>Discard changes</Button></div>
            ) : null}
            <div className="px-4 py-3">
              <SwitchRow label="Snapshots" checked={status.config.snapshots} disabled={busy}
                onChange={(snapshots) => void run("snapshots", () => rpc.call("checks.configPatch", { projectId, patch: { snapshots } }))}
                hint={<>Pass <code>--committed-state</code> and <code>--candidate-snapshot</code> to the script.</>} />
            </div>
          </div>
          <div className="space-y-1 text-xs" data-testid="checks-status">
            {status.alerts.length || status.findings ? (
              <details className="rounded-md border border-border">
                <DisclosureSummary className="px-3 py-2">
                  <span>Last run {when(status.lastRun)} · {status.alerts.length} {status.alerts.length === 1 ? "alert" : "alerts"}</span>
                </DisclosureSummary>
                <div className="space-y-2 border-t border-border px-3 py-2">
                  {status.alerts.length ? <div data-testid="checks-alerts" className="text-amber-600 dark:text-amber-400"><p className="font-medium">Alerts</p><ul className="list-disc pl-4">{status.alerts.map((alert) => <li key={`${alert.at}-${alert.key}`}>{alert.state}: {alert.key}</li>)}</ul></div> : null}
                  {status.findings ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs" data-testid="checks-findings" aria-label="Findings of the last run">{status.findings.body.trimEnd()}</pre> : null}
                </div>
              </details>
            ) : null}
            <p>{!status.alerts.length && !status.findings ? <>Last run {when(status.lastRun)} · </> : null}Next run {when(status.nextRun)} · exit {status.exitCode ?? "–"}{status.failureStage ? ` · ${status.failureStage} failure` : ""}</p>
            {status.error ? <p className="text-destructive">{status.error}</p> : null}
            {status.deliveryError && !status.blocked ? <p className="text-destructive">{status.deliveryError}</p> : null}
            {status.lastDelivery ? <p>Last report {when(status.lastDelivery.at)} to {deliveredTo ? names.get(deliveredTo) ?? deliveredTo : "no manager"} ({status.lastDelivery.receipt?.mode ?? "recorded"})</p> : null}
            {status.pending ? <p>Report waiting for delivery since {status.pending.stagedAt ? formatRelativeTime(status.pending.stagedAt, Date.now()) : "–"}.</p> : null}
            {status.managerError ? <p className="text-amber-600 dark:text-amber-400">Manager: {status.managerError}</p> : null}
            {status.pushError ? <p className="text-amber-600 dark:text-amber-400">Push: {status.pushError}</p> : null}
            {status.stateMismatch ? (
              <p className="flex flex-wrap items-center gap-2 text-amber-600 dark:text-amber-400" data-testid="checks-mismatch">{status.stateMismatch}
                <Button size="sm" className="h-7 px-2.5" variant="outline" disabled={busy || status.config.enabled || status.draining} onClick={() => void run("reset", () => rpc.call("resetChecksState", { projectId }))}>Reset state</Button>
              </p>
            ) : null}
            {status.awaitingRetry ? (
              <p className="flex flex-wrap items-center gap-2" data-testid="checks-retry">{status.blocked}. Work Board cannot tell whether the report reached the manager / Agent Hub. Retry sends it to the manager and may duplicate it; Waive gives it up.
                <Button size="sm" className="h-7 px-2.5" variant="outline" disabled={busy} onClick={() => void run("retryReport", () => rpc.call("retryChecksReport", { projectId }))}>Retry</Button>
                <Button size="sm" className="h-7 px-2.5" variant="outline" disabled={busy} onClick={() => void run("waiveReport", () => rpc.call("waiveChecksReport", { projectId }))}>Waive</Button>
              </p>
            ) : null}
          </div>
        </>
      ) : null}
      <details className="rounded-md border border-border text-sm">
        <DisclosureSummary className="px-3 py-2.5"><span className="font-medium">Runner paths (all projects)</span></DisclosureSummary>
        <div className="space-y-3 border-t border-border p-3">
          <p className="flex items-center gap-1 text-xs text-muted-foreground">A change here applies to all projects.
            <InfoButton label="runner paths">How every project's repository-check script is launched. A change here applies to all projects, not only this one.</InfoButton></p>
          <RunnerPaths save={saving} />
        </div>
      </details>
    </SettingsCard>
  );
}
