import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "./components/ui/button";
import { Input } from "./components/ui/input";

type Thread = Awaited<ReturnType<ReturnType<typeof useSdk>["threads"]["list"]>>[number];
export const managerThreadTitle = (thread: Thread) => thread.title || thread.titleFallback || thread.id;
const PAGE = 50;

export function ManagerThreadChooser({ projectId, current, onPick, onClose }: {
  projectId: string; current: string; onPick: (id: string, title: string) => void; onClose: () => void;
}) {
  const sdk = useSdk();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const heading = useId();
  const [threads, setThreads] = useState<Thread[]>();
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(PAGE);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    search.current?.focus();
    return () => { element.close(); };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      const threads = new Map<string, Thread>();
      for (let offset = 0; !abort.signal.aborted; offset += PAGE) {
        const page = await sdk.threads.list({ projectId, archived: false, offset, limit: PAGE, signal: abort.signal });
        for (const thread of page) {
          if (thread.projectId === projectId && thread.archivedAt == null && thread.deletedAt == null
            && thread.visibility !== "hidden" && thread.status !== "stopping") threads.set(thread.id, thread);
        }
        if (page.length < PAGE) {
          const live = [...threads.values()];
          return [...live.filter(thread => thread.parentThreadId === null), ...live.filter(thread => thread.parentThreadId !== null)];
        }
      }
      return [];
    }
    void load().then(result => {
      if (!abort.signal.aborted) setThreads(result);
    }, () => {
      if (!abort.signal.aborted) setError(true);
    });
    return () => abort.abort();
  }, [projectId, sdk]);

  const filter = query.trim().toLowerCase();
  const matches = threads?.filter(thread => `${managerThreadTitle(thread)} ${thread.id}`.toLowerCase().includes(filter));
  return <dialog ref={dialog} aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); onClose(); }}
    className="fixed inset-0 m-auto box-border max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] min-w-0 max-w-lg overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-4 text-foreground shadow-xl backdrop:bg-black/50">
    <div className="flex items-center justify-between gap-3">
      <h2 id={heading} className="min-w-0 text-sm font-semibold">Choose the catalog manager</h2>
      <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={onClose}>Close</Button>
    </div>
    <Input ref={search} aria-label="Search project threads" placeholder="Search by title or thread ID" className="my-3 h-8"
      value={query} onChange={event => { setQuery(event.target.value); setVisible(PAGE); }} />
    <div className="max-h-72 min-w-0 space-y-1 overflow-y-auto" aria-busy={!threads && !error}>
      {!filter && <Button type="button" variant="ghost" aria-pressed={!current} className="h-8 w-full justify-start"
        onClick={() => onPick("", "No manager")}>No manager</Button>}
      {matches?.slice(0, visible).map(thread => {
        const title = managerThreadTitle(thread);
        return <Button key={thread.id} type="button" variant="ghost" aria-pressed={thread.id === current}
          className="h-8 w-full min-w-0 justify-between gap-3 overflow-hidden text-left"
          onClick={() => onPick(thread.id, title)}>
          <span title={title} className="min-w-0 truncate">{title}</span>
          {thread.id === current && <span className="shrink-0 text-xs text-muted-foreground">Current</span>}
        </Button>;
      })}
      {error ? <p role="alert" className="text-xs text-destructive">Could not load threads. Reopen the chooser to retry.</p>
        : !matches ? <p role="status" className="text-xs text-muted-foreground">Loading project threads…</p>
        : !matches.length && <p className="text-xs text-muted-foreground">No matching threads.</p>}
    </div>
    {matches && matches.length > visible && <Button type="button" size="sm" variant="outline" className="mt-2"
      onClick={() => setVisible(visible + PAGE)}>Show more threads</Button>}
  </dialog>;
}
