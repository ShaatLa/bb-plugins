import { useEffect, useState, type ReactNode } from "react";
import { Markdown, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import type { methods, Entry, rpcContract } from "./contract";
import { tableBox } from "./controls";

const labels = { title: "Entry title", failure: "Failure description", gap: "Process gap", links: "Entry links" };
type Field = keyof typeof labels;
const action = "cursor-pointer rounded-sm text-sm underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring";
const body = "max-w-[72ch] whitespace-pre-wrap [overflow-wrap:anywhere]";

export function EntryDetail({ entry, date, renderLinks }: {
  entry: Entry; date: (at: number) => string; renderLinks: (links: string[]) => ReactNode;
}) {
  const [history, setHistory] = useState(false);
  return <>
    {entry.translationPending && <p role="status" className="rounded-md bg-muted/45 px-2 py-1.5 text-xs font-medium">
      Translation pending independent confirmation
    </p>}
    <div className="space-y-1">
      <h4 className={`${body} font-medium`}>{entry.title}</h4>
      <h4 className="text-xs text-muted-foreground">{labels.failure}</h4>
      <div className={`${tableBox} ${body}`}><Markdown content={entry.failure} /></div>
    </div>
    <div className="space-y-1 rounded-md bg-muted/45 p-3">
      <h4 className="font-medium">{labels.gap}</h4>
      <div className={`${tableBox} ${body}`}><Markdown content={entry.gap} /></div>
    </div>
    {entry.links.length > 0 && <div className="space-y-1">
      <h4 className="font-medium">{labels.links}</h4>
      {renderLinks(entry.links)}
    </div>}
    <details onToggle={event => setHistory(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-sm text-xs text-muted-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">Entry history</summary>
      {history && <EntryHistory key={entry.revision} entry={entry} date={date} />}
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
