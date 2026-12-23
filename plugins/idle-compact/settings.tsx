// The limit that compacts a thread before its next message: the common one, and the projects that have their own.
import { useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { Limits, Metric, ProjectRow, rpcContract } from "./server";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";

type Write = { projectId?: string } & ({ key: "metric"; value: Metric | null } | { key: "thresholdTokens" | "thresholdPercent"; value: number | null });
const unitNames: Record<Metric, string> = { tokens: "tokens", percent: "% of window", off: "off" };
const numberKey = { tokens: "thresholdTokens", percent: "thresholdPercent" } as const;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const card = "divide-y divide-border rounded-lg border border-border";

function limitText(limits: Limits) {
  if (limits.metric === "off") return "“off”";
  return limits.metric === "tokens" ? `${limits.thresholdTokens.toLocaleString("en-US")} tokens` : `${limits.thresholdPercent}% of the window`;
}

/** A project's limit as it applies, and how much of it is the project's own. */
function projectLimit(common: Limits, project: ProjectRow) {
  const unit = project.metric ?? common.metric;
  const own = unit === "off" ? undefined : project[numberKey[unit]];
  // A number kept only for the other unit changes nothing, so it does not list the project.
  const listed = project.metric !== undefined || own !== undefined;
  // Listed, yet part of it still follows the common row. An own "off" takes nothing from it.
  const partial = listed && unit !== "off" && (project.metric === undefined || (project.metric === common.metric && own === undefined));
  const hint = unit === "off" || (project.metric !== undefined && own !== undefined) ? `Instead of the common ${limitText(common)}`
    : own !== undefined ? "Own number, common unit" : "Own unit, number from the common settings";
  return { unit, own, value: unit === "off" ? undefined : own ?? common[numberKey[unit]], listed, partial, hint };
}

export function ActiveThreads() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<{ common: Limits; projects: ProjectRow[] }>();
  const [loadError, setLoadError] = useState("");
  const [projectError, setProjectError] = useState("");
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  async function load() {
    try {
      const [common, { items }] = await Promise.all([rpc.call("config.get", {}), rpc.call("projects.list", {})]);
      setData({ common: common as Limits, projects: items });
      setLoadError("");
    } catch (cause) { setLoadError(message(cause)); }
  }
  useEffect(() => { void load(); }, []);

  // One action's writes at a time, in order; the server values are re-read after each action, a failed one included.
  function write(writes: Write[]) {
    const result = queue.current.then(async () => {
      try { for (const input of writes) await rpc.call("config.set", input); } finally { await load(); }
    });
    queue.current = result.catch(() => {});
    return result;
  }

  if (!data) return loadError ? <p role="alert" className="text-sm text-destructive">{loadError}</p> : <p className="text-sm text-muted-foreground">Loading…</p>;

  const { common, projects } = data;
  const rows = projects.map(project => ({ project, ...projectLimit(common, project) }));
  const listed = rows.filter(row => row.listed), unlisted = rows.filter(row => !row.listed);
  const partial = listed.filter(row => row.partial).length;
  const unused = listed.length > 0 && unlisted.length === 0 && partial === 0;
  const commonHint = !listed.length ? "" : unused ? "Not used: every project has its own limit"
    : `Used by ${unlisted.length} of ${projects.length} projects${partial ? ` · ${partial} more use part of it` : ""}`;

  // Adding and removing report under the list: a failed removal can take its row away and leave a value behind.
  async function change(name: string, writes: Write[]) {
    setProjectError("");
    try { await write(writes); }
    catch (cause) { setProjectError(`${name}: ${message(cause)}`); }
  }

  function add(projectId: string, name: string) {
    // The number first: with the common unit still in force it changes nothing until the unit is the project's own.
    const writes: Write[] = common.metric === "off" ? [] : [{ projectId, key: numberKey[common.metric], value: common[numberKey[common.metric]] }];
    return change(name, [...writes, { projectId, key: "metric", value: common.metric }]);
  }

  // The other unit's number first (no effect), then the unit, then the number in use: every step in between is the
  // previous limit or the common one.
  const clear = (projectId: string, unit: Metric): Write[] => [
    ...(["tokens", "percent"] as const).filter(other => other !== unit).map(other => ({ projectId, key: numberKey[other], value: null })),
    { projectId, key: "metric", value: null },
    ...(unit === "off" ? [] : [{ projectId, key: numberKey[unit], value: null }]),
  ];

  return (
    <div className="space-y-3">
      {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
      <div className={card}>
        <Row title={listed.length ? "Common limit" : "All projects"} hint={commonHint} dimmed={unused} label="the common limit"
          unit={common.metric} value={common.metric === "off" ? undefined : common[numberKey[common.metric]]}
          stored={common.metric === "off" ? undefined : common[numberKey[common.metric]]} write={write} />
      </div>
      <h4 className="pt-1 text-xs text-muted-foreground">Projects with their own limit</h4>
      <div className={card}>
        {listed.map(({ project, unit, value, own, hint }) => (
          <Row key={project.id} projectId={project.id} title={project.name} hint={hint} label={project.name} unit={unit} value={value}
            stored={own} write={write} remove={() => void change(project.name, clear(project.id, unit))} />
        ))}
        {unlisted.length > 0 && (
          <div className="px-4 py-2">
            <Select value="" onValueChange={id => void add(id, unlisted.find(({ project }) => project.id === id)!.project.name)}>
              <SelectTrigger aria-label="Add project" className="w-auto justify-start gap-1 border-0 px-0 text-muted-foreground">
                <Icon name="Plus" className="size-4" />Add project
              </SelectTrigger>
              <SelectContent>{unlisted.map(({ project }) => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        )}
      </div>
      {projectError && <p role="alert" className="text-xs text-destructive">{projectError}</p>}
    </div>
  );
}

type RowProps = {
  projectId?: string; title: string; hint: string; dimmed?: boolean; label: string;
  unit: Metric; value: number | undefined; stored: number | undefined; write: (writes: Write[]) => Promise<void>; remove?: () => void;
};

/** One limit: its number and unit, and for a project the button that returns it to the common limit. */
function Row({ projectId, title, hint, dimmed, label, unit, value, stored, write, remove }: RowProps) {
  const [error, setError] = useState("");
  // The common row sends no projectId at all: RPC refuses an undefined value.
  const target = projectId === undefined ? {} : { projectId };
  async function save(writes: Write[]) {
    setError("");
    try { await write(writes); return true; }
    catch (cause) { setError(message(cause)); return false; }
  }
  return (
    <div role="group" aria-label={title} className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${dimmed ? "opacity-50" : ""}`}>
      <div className="min-w-0 flex-1 basis-64">
        <div className="text-sm font-medium">{title}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div className="flex items-center gap-2">
        {unit === "off" || value === undefined ? <span aria-hidden className="w-28" /> : (
          // Keyed by the unit, so a draft typed for one unit is never saved as the other's.
          <NumberInput key={unit} label={label} unit={unit} value={value} stored={stored} onError={setError}
            onSave={next => save([{ ...target, key: numberKey[unit], value: next }])} />
        )}
        <Select value={unit} onValueChange={next => void save([{ ...target, key: "metric", value: next as Metric }])}>
          <SelectTrigger aria-label={`Unit for ${label}`} className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(unitNames).map(([key, name]) => <SelectItem key={key} value={key}>{name}</SelectItem>)}</SelectContent>
        </Select>
        {remove
          ? <span title="Use the common limit"><Button variant="ghost" size="icon" aria-label={`Use the common limit for ${label}`} onClick={remove}><Icon name="Trash2" /></Button></span>
          : <span aria-hidden className="w-9" />}
      </div>
      {error && <p role="alert" className="w-full text-right text-xs text-destructive">{error}</p>}
    </div>
  );
}

type NumberProps = { label: string; unit: "tokens" | "percent"; value: number; stored: number | undefined; onSave: (value: number) => Promise<boolean>; onError: (text: string) => void };

/** Shows `value` and saves on blur or Enter once valid; an inherited number typed again is not `stored`, so it is saved. */
function NumberInput({ label, unit, value, stored, onSave, onError }: NumberProps) {
  const [draft, setDraft] = useState<string>();
  // The number last sent and not yet read back, so reverting an edit while its save is in flight is sent too.
  const sent = useRef<number | undefined>(undefined);
  async function save() {
    if (draft === undefined) return;
    const text = draft.trim(), next = Number(text), max = unit === "percent" ? 100 : Number.MAX_SAFE_INTEGER;
    if (!(/^\d+$/.test(text) && next >= 1 && next <= max)) return onError(unit === "percent" ? "Enter a whole number from 1 to 100" : "Enter a whole number of tokens above 0");
    onError("");
    if (next === (sent.current ?? stored)) { if (sent.current === undefined) setDraft(undefined); return; }
    sent.current = next;
    const saved = await onSave(next);
    if (sent.current !== next) return;
    sent.current = undefined;
    // A failed number stays in the field, beside its error.
    if (saved) setDraft(current => current?.trim() === String(next) ? undefined : current);
  }
  return (
    <Input aria-label={`Number for ${label}`} className="w-28 text-right tabular-nums" inputMode="numeric" value={draft ?? String(value)}
      onChange={event => setDraft(event.target.value)} onBlur={() => void save()} onKeyDown={event => { if (event.key === "Enter") void save(); }} />
  );
}
