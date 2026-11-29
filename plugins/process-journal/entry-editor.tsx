import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { experimental_Icon as Icon, Markdown, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import { methods, type Entry, type rpcContract } from "./contract";
import { JournalCheckbox } from "./controls";

const labels = { title: "Entry title", failure: "Failure description", gap: "Process gap", links: "Entry links" };
type Field = keyof typeof labels;
type Draft = { field: Field; revision: number; value: string; translation: boolean };
const pencil = "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";
const control = "w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const action = "cursor-pointer rounded-sm text-sm underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const body = "max-w-[72ch] whitespace-pre-wrap [overflow-wrap:anywhere]";
const fieldValue = (entry: Entry, field: Field) => field === "links" ? entry.links.join("\n") : entry[field];

export function EntryEditor({ entry, date, refresh, renderLinks }: {
  entry: Entry; date: (at: number) => string; refresh: () => void; renderLinks: (links: string[]) => ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [saved, setSaved] = useState<Entry>();
  const [draft, setDraft] = useState<Draft>();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const cancelled = useRef(false);
  const [history, setHistory] = useState(false);
  const current = saved && saved.revision > entry.revision ? saved : entry;
  const stale = !!draft && draft.revision !== current.revision;
  const error = stale ? "Entry changed. Compare your draft with the current value before editing again." : problem;

  function discard() {
    cancelled.current = true;
    setProblem("");
    setDraft(undefined);
  }

  async function save(retry = false) {
    if (!draft || cancelled.current || stale || (problem && !retry) || saving.current) return;
    const value = draft.value.trim();
    if (value === fieldValue(current, draft.field)) { discard(); return; }
    const parsed = methods["entry.update"].input.safeParse({
      projectId: current.projectId, entryId: current.id, revision: draft.revision,
      ...(draft.translation ? { translation: true } : {}),
      patch: { [draft.field]: draft.field === "links" ? value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : value },
    });
    if (!parsed.success) {
      setProblem(parsed.error.issues[0]?.message ?? "Enter a valid value.");
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      setSaved(await rpc.call("entry.update", parsed.data));
      discard();
      refresh();
    } catch (cause) {
      setProblem(cause instanceof Error ? cause.message : "Could not save the entry.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  function field(key: Field, label: ReactNode, value?: ReactNode) {
    const name = labels[key];
    const editing = draft?.field === key;
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || busy) return;
      if (event.key === "Escape") { event.preventDefault(); discard(); }
      if (event.key === "Enter" && (key === "title" || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void save(true);
      }
    };
    const props = editing ? {
      autoFocus: true, readOnly: busy, className: control, "aria-label": name, value: draft.value,
      onChange: (event: { target: { value: string } }) => {
        setProblem("");
        setDraft({ ...draft, value: event.target.value });
      },
      onKeyDown,
    } : null;
    return <div className="min-w-0 space-y-1">
      <div className="flex min-w-0 items-center gap-1">
        {label}
        {!editing && <button type="button" aria-label={`Edit ${name.toLowerCase()}`} title={`Edit ${name.toLowerCase()}`}
          className={pencil} disabled={!!draft} onClick={() => {
            cancelled.current = false;
            setDraft({ field: key, value: fieldValue(current, key), revision: current.revision, translation: current.translationPending ?? false });
          }}>
          <Icon name="Edit" aria-hidden className="size-3.5" />
        </button>}
      </div>
      {props && draft ? <div className="space-y-1.5" onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) void save();
      }}>
        {key === "title" ? <input {...props} /> : <textarea {...props} rows={3} />}
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <JournalCheckbox checked={draft.translation} disabled={busy || stale}
            onChange={event => { setProblem(""); setDraft({ ...draft, translation: event.currentTarget.checked }); }} />
          This is a translation
        </label>
        {error && <div className="space-y-1.5">
          <p role="alert" className="text-xs text-destructive">{error}</p>
          {stale && <div className="text-xs text-muted-foreground"><p>Current value</p><p className={body}>{fieldValue(current, key) || "Empty"}</p></div>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={action} onClick={refresh}>Reload entry</button>
            <button type="button" className={action} onClick={discard}>Discard draft</button>
          </div>
        </div>}
      </div> : value}
    </div>;
  }

  return <>
    {current.translationPending && <p role="status" className="rounded-md bg-muted/45 px-2 py-1.5 text-xs font-medium">
      Translation pending independent confirmation
    </p>}
    <div className="space-y-1">
      {field("title", <h4 className={`${body} font-medium`}>{draft?.field === "title" ? labels.title : current.title}</h4>)}
      {field("failure", <h4 className="text-xs text-muted-foreground">{labels.failure}</h4>, <div className={body}><Markdown content={current.failure} /></div>)}
    </div>
    <div className="space-y-1 rounded-md bg-muted/45 px-3 pb-3 pt-1">
      {field("gap", <h4 className="font-medium">{labels.gap}</h4>, <div className={body}><Markdown content={current.gap} /></div>)}
    </div>
    {field("links", <h4 className="font-medium">{labels.links}</h4>, renderLinks(current.links))}
    <details onToggle={event => setHistory(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">Entry history</summary>
      {history && <EntryHistory key={current.revision} entry={current} date={date} />}
    </details>
  </>;
}

function Comparison({ previous, value }: { previous: string | string[]; value: string | string[] }) {
  const display = (text: string | string[]) => (Array.isArray(text) ? text.join("\n") : text) || "Empty";
  return <dl className="grid gap-2 text-xs @sm:grid-cols-2">
    <div><dt className="font-medium">Previous</dt><dd className={body}>{display(previous)}</dd></div>
    <div><dt className="font-medium">Updated</dt><dd className={body}>{display(value)}</dd></div>
  </dl>;
}

function EntryHistory({ entry, date }: { entry: Entry; date: (at: number) => string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [before, setBefore] = useState<number>();
  const [page, setPage] = useState<z.infer<typeof methods["entry.history"]["output"]>>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setError("");
    rpc.call("entry.history", { projectId: entry.projectId, entryId: entry.id, limit: 25,
      ...(before === undefined ? {} : { beforeRevision: before }) }).then(
      result => { if (active) setPage(result); },
      cause => { if (active) setError(cause instanceof Error ? cause.message : "Could not load entry history."); },
    );
    return () => { active = false; };
  }, [rpc, entry.projectId, entry.id, before, retry]);

  const pending = page?.pendingTranslation;
  return <div className="mt-2 space-y-2">
    {error && <p role="alert" className="text-xs text-destructive">{error} <button type="button" className={action} onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    {!error && !page && <p role="status">Loading entry history…</p>}
    {page?.items.length === 0 && <p className="text-xs text-muted-foreground">No entry edits.</p>}
    {pending?.revision === entry.revision && <section aria-label="Pending translation comparison" className="space-y-2 rounded-md border border-border-hairline p-2">
      <h5 className="text-sm font-medium">Pending translation comparison</h5>
      <p className="text-xs text-muted-foreground">Revision {pending.baseRevision} → {pending.revision}</p>
      {(Object.keys(labels) as Field[]).map(field => <div className="space-y-1" key={field}>
        <h6 className="text-xs font-medium">{labels[field]}</h6>
        <Comparison previous={pending.before[field]} value={entry[field]} />
      </div>)}
    </section>}
    {page?.items.map(edit => <section key={edit.revision} className="space-y-1 rounded-md border border-border-hairline p-2">
      <h5 className="text-sm font-medium">{edit.field === "translation" ? `Translation ${edit.verdict}` : labels[edit.field]}</h5>
      <p className="text-xs text-muted-foreground">{date(edit.at)} · {edit.actor} · Revision {edit.revision}</p>
      {edit.field === "translation" ? (edit.feedback && <p className={body}>{edit.feedback}</p>) : <>
        {edit.translation && <p className="text-xs text-muted-foreground">Marked as translation</p>}
        <Comparison previous={edit.previous} value={edit.value} />
      </>}
    </section>)}
    <div className="flex flex-wrap gap-2">
      {before != null && <button type="button" className={action} onClick={() => setBefore(undefined)}>Latest edits</button>}
      {page?.nextBeforeRevision != null && <button type="button" className={action} onClick={() => setBefore(page.nextBeforeRevision!)}>Older edits</button>}
    </div>
  </div>;
}
