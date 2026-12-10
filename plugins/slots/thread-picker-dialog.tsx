import { useEffect, useId, useReducer, useRef, useState } from "react";
import { useViewportDialog } from "./use-viewport-dialog";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "./components/ui/button";

export const PICKER_PAGE = 50;
/** Sessions read per project, top-level and sub-sessions each: the filter pages in the background up to it. */
export const PICKER_CAP = 1000;
const PARALLEL_FIRST_PAGES = 4;
const THREAD_ID = /^thr_[a-z0-9]{8,}$/i;
const threadTitle = (thread: { title?: string | null; titleFallback?: string | null }) => thread.title ?? thread.titleFallback ?? "Untitled session";

type Sdk = ReturnType<typeof useSdk>;
type Thread = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];
type Project = { id: string; name: string; updatedAt: number };
type Kind = "tops" | "subs";
// One list of sessions of one project, read page by page. `offset` moves only after a page was applied, so a failed page is retried, never skipped.
type Pages = { rows: Thread[]; offset: number; done: boolean; loaded: boolean; pending: boolean; error: string | null };
type Group = { tops: Pages; subs: Pages };
const emptyPages = (): Pages => ({ rows: [], offset: 0, done: false, loaded: false, pending: false, error: null });
const visible = (thread: Thread) => thread.deletedAt == null && thread.archivedAt == null && thread.visibility !== "hidden" && thread.status !== "stopping";
const capped = (pages: Pages) => !pages.done && pages.offset >= PICKER_CAP;
/** The filter stopped paging this project at the cap and nothing was read beyond it yet. */
const stoppedAtCap = (pages: Pages) => !pages.done && pages.offset === PICKER_CAP;

/** Picks one BB session of any project; `onSelect` rejects to keep the dialog open with the server's refusal beside the row. */
export function ThreadPickerDialog({ onSelect, onClose }: { onSelect: (threadId: string) => Promise<void>; onClose: () => void }) {
  const sdk = useSdk();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId(), description = useId();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  // The lookup of one thread id: pending, failed or done, kept apart per id and shown only while that id is still in the filter.
  const [lookup, setLookup] = useState<{ id: string; state: "pending" | "failed" | "done"; rows: Thread[] } | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  // The session being chosen stays on screen, with the server's refusal, however the filter changes meanwhile.
  const [pinned, setPinned] = useState<{ thread: Thread; project: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<{ id: string; message: string } | null>(null);
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const groups = useRef(new Map<string, Group>());
  const subsOpen = useRef(new Set<string>());
  const life = useRef<AbortController | null>(null), filterSignal = useRef<AbortController | null>(null);
  const loopBusy = useRef(false);
  const pinnedBox = useRef<HTMLElement>(null), dismissButton = useRef<HTMLButtonElement>(null), filterInput = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  // Ids match case-insensitively, so the lookup and its result are keyed by the lowercase id the server stores.
  const idQuery = THREAD_ID.test(query.trim()) ? query.trim().toLowerCase() : "";
  useViewportDialog(dialog, (element) => element.querySelector("input")?.focus());
  // The chosen row moves to the top of the list: bring it into view and take focus there, so a refusal is never left above the visible part of the list.
  const pinnedId = pinned?.thread.id;
  useEffect(() => {
    if (!pinnedId) return;
    pinnedBox.current?.scrollIntoView?.({ block: "start" });
    pinnedBox.current?.focus({ preventScroll: true });
  }, [pinnedId]);
  useEffect(() => {
    if (!refused) return;
    pinnedBox.current?.scrollIntoView?.({ block: "start" });
    dismissButton.current?.focus({ preventScroll: true });
  }, [refused]);

  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    filterSignal.current = controller;
    return () => controller.abort();
  }, [needle]);
  useEffect(() => {
    const controller = new AbortController();
    setProjectsError(null);
    sdk.projects.list({ includePersonal: true, signal: controller.signal }).then((list) => {
      if (controller.signal.aborted) return;
      const sorted = [...list].map((project) => ({ id: project.id, name: project.name, updatedAt: project.updatedAt })).sort((a, b) => b.updatedAt - a.updatedAt);
      for (const project of sorted) if (!groups.current.has(project.id)) groups.current.set(project.id, { tops: emptyPages(), subs: emptyPages() });
      setProjects(sorted);
    }).catch(() => { if (!controller.signal.aborted) setProjectsError("Unable to load projects."); });
    return () => controller.abort();
  }, [sdk, attempt]);
  useEffect(() => {
    if (!idQuery) { setLookup(null); return; }
    const controller = new AbortController();
    setLookup({ id: idQuery, state: "pending", rows: [] });
    sdk.threads.list({ threadIds: [idQuery], archived: false, signal: controller.signal }).then((rows) => { if (!controller.signal.aborted) setLookup({ id: idQuery, state: "done", rows: rows.filter(visible) }); })
      .catch(() => { if (!controller.signal.aborted) setLookup({ id: idQuery, state: "failed", rows: [] }); });
    return () => controller.abort();
  }, [sdk, idQuery, lookupAttempt]);

  async function load(project: Project, kind: Kind, signal: AbortSignal, isLoop = false) {
    const pages = groups.current.get(project.id)![kind];
    // The cap bounds only the filter's own background paging; an explicit Load more goes on past it.
    if (pages.pending || pages.done || (isLoop && capped(pages))) return;
    pages.pending = true; pages.error = null;
    if (isLoop) loopBusy.current = true;
    refresh();
    try {
      const page = await sdk.threads.list({ projectId: project.id, hasParent: kind === "subs", archived: false, limit: PICKER_PAGE, offset: pages.offset, signal });
      if (!signal.aborted) {
        const known = new Set(pages.rows.map((thread) => thread.id));
        pages.rows.push(...page.filter((thread) => !known.has(thread.id)));
        pages.offset += page.length;
        pages.loaded = true;
        if (page.length < PICKER_PAGE) pages.done = true;
      }
    } catch { if (!signal.aborted) pages.error = `Unable to load the sessions of ${project.name}.`; }
    finally {
      pages.pending = false;
      if (isLoop) loopBusy.current = false;
      if (!life.current?.signal.aborted) refresh();
    }
  }

  // After every render: start the first pages (a few at a time), then, while a filter is set, read one more page of the next project, in order.
  useEffect(() => {
    if (!projects || !life.current || life.current.signal.aborted) return;
    let starting = projects.filter((project) => groups.current.get(project.id)!.tops.pending).length;
    for (const project of projects) {
      const pages = groups.current.get(project.id)!.tops;
      if (starting >= PARALLEL_FIRST_PAGES) break;
      if (!pages.loaded && !pages.pending && !pages.error && !pages.done) { starting++; void load(project, "tops", life.current.signal); }
    }
    if (needle && !loopBusy.current && filterSignal.current && !filterSignal.current.signal.aborted) {
      const next = projects.find((project) => { const pages = groups.current.get(project.id)!.tops; return pages.loaded && !pages.pending && !pages.done && !pages.error && !capped(pages); });
      if (next) void load(next, "tops", filterSignal.current.signal, true);
    }
  });

  // Until the effect has started the lookup for this id, it counts as pending: nothing from another id is shown.
  const lookupState = idQuery === "" ? null : lookup && lookup.id === idQuery ? lookup.state : "pending";
  const exact = lookup && lookup.id === idQuery && lookup.state === "done" ? lookup.rows : [];
  const projectName = new Map((projects ?? []).map((project) => [project.id, project.name]));
  const matches = (project: Project, thread: Thread) => !needle || project.name.toLowerCase().includes(needle) || `${project.name} ${threadTitle(thread)} ${thread.id}`.toLowerCase().includes(needle);
  // The pinned session shows once, in its own section, even when it was chosen from the id lookup.
  const matchingId = exact.filter((thread) => thread.id !== pinned?.thread.id);
  const exactIds = new Set([...exact.map((thread) => thread.id), ...(pinned ? [pinned.thread.id] : [])]);
  const searching = needle !== "" && (projects ?? []).some((project) => { const pages = groups.current.get(project.id)!.tops; return !pages.done && !pages.error && !capped(pages); });
  const send = async (thread: Thread, project: string) => {
    setSending(true); setRefused(null); setPinned({ thread, project });
    try { await onSelect(thread.id); onClose(); }
    catch (cause) { setRefused({ id: thread.id, message: cause instanceof Error ? cause.message : "Unable to select this session." }); setSending(false); }
  };
  const row = (project: string, thread: Thread) => <div key={thread.id}>
    <Button variant="ghost" disabled={sending} className="h-auto w-full justify-between gap-3 py-2 text-left" onClick={() => void send(thread, project)}>
      <span className="min-w-0 flex-1" title={`${project} · ${threadTitle(thread)}`}><span className="block truncate text-xs text-muted-foreground">{project}</span><span className="block truncate">{threadTitle(thread)}</span></span><span className="shrink-0 text-xs text-muted-foreground">{thread.status}</span>
    </Button>
    {refused?.id === thread.id && <p role="alert" className="flex flex-wrap items-center gap-2 px-3 pb-1 text-xs text-destructive-text">{refused.message}
      <Button ref={dismissButton} variant="ghost" size="sm" onClick={() => { setRefused(null); setPinned(null); filterInput.current?.focus(); }}>Dismiss</Button></p>}
  </div>;
  const more = (project: Project, kind: Kind) => {
    const pages = groups.current.get(project.id)![kind];
    return <>
      {pages.error && <p role="alert" className="flex flex-wrap items-center gap-2 px-3 text-xs text-destructive-text">{pages.error}
        <Button variant="outline" size="sm" onClick={() => void load(project, kind, life.current!.signal)}>Retry</Button></p>}
      {needle !== "" && kind === "tops" && stoppedAtCap(pages) && <p className="px-3 text-xs text-muted-foreground">Showing the first {PICKER_CAP} sessions of {project.name}</p>}
      {!pages.done && !pages.error && pages.loaded && <Button variant="outline" size="sm" className="ml-3" disabled={pages.pending || sending} onClick={() => void load(project, kind, life.current!.signal)}>Load more sessions</Button>}
    </>;
  };
  const rendered = (projects ?? []).map((project) => {
    const group = groups.current.get(project.id)!;
    const tops = group.tops.rows.filter((thread) => visible(thread) && !exactIds.has(thread.id) && matches(project, thread));
    const subs = group.subs.rows.filter((thread) => visible(thread) && !exactIds.has(thread.id) && matches(project, thread));
    // Unfiltered, every project keeps its group so its Sub-sessions stay reachable even when it has no visible top-level session; a filter hides the groups with no match.
    // A project whose name matches the filter stays too: its children can only be opened from its group. An error stays visible as well.
    const quiet = needle !== "" && tops.length === 0 && subs.length === 0 && !project.name.toLowerCase().includes(needle) && !group.tops.error && !group.subs.error && !stoppedAtCap(group.tops);
    if (quiet) return null;
    return <section key={project.id} aria-label={project.name} className="space-y-1">
      <h3 className="px-3 pt-2 text-xs font-semibold text-muted-foreground">{project.name}</h3>
      {tops.map((thread) => row(project.name, thread))}
      {more(project, "tops")}
      <details open={subsOpen.current.has(project.id) || undefined} onToggle={(event) => {
        const open = (event.currentTarget as HTMLDetailsElement).open;
        if (open) { subsOpen.current.add(project.id); if (!group.subs.loaded) void load(project, "subs", life.current!.signal); } else subsOpen.current.delete(project.id);
      }} className="px-1">
        <summary className="cursor-pointer px-2 py-1 text-xs text-muted-foreground">Sub-sessions{group.subs.error ? " · failed to load" : group.subs.loaded && needle ? ` · ${subs.length} shown` : ""}</summary>
        <div className="space-y-1">
          {subs.map((thread) => row(project.name, thread))}
          {group.subs.pending && <p role="status" className="px-3 text-xs text-muted-foreground">Loading sessions…</p>}
          {group.subs.loaded && !group.subs.pending && subs.length === 0 && <p className="px-3 text-xs text-muted-foreground">No sub-sessions.</p>}
          {more(project, "subs")}
        </div>
      </details>
    </section>;
  });
  const anyRow = matchingId.length > 0 || (projects ?? []).some((project) => { const group = groups.current.get(project.id)!; return [...group.tops.rows, ...group.subs.rows].some((thread) => visible(thread) && matches(project, thread)); });
  const pendingFirst = projects === null || (projects ?? []).some((project) => !groups.current.get(project.id)!.tops.loaded && !groups.current.get(project.id)!.tops.error);
  return <dialog ref={dialog} aria-labelledby={heading} aria-describedby={description}
    onCancel={(event) => { event.preventDefault(); if (!sending) onClose(); }}
    className="fixed right-auto bottom-auto m-0 box-border w-[32rem] min-w-0 -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-4 text-foreground shadow-xl backdrop:bg-black/60">
    <div className="flex items-start justify-between gap-3">
      <h2 id={heading} className="min-w-0 text-lg font-semibold">Choose observer thread</h2>
      <Button variant="outline" size="sm" className="shrink-0" disabled={sending} onClick={onClose}>Close</Button>
    </div>
    <p id={description} className="my-3 break-words text-xs text-muted-foreground">Choose a session to receive Machine Slots notifications. Sessions of any project that run on this BB server or on a machine listed in Other machines.</p>
    <input ref={filterInput} aria-label="Filter sessions" placeholder="Filter by project, session or id" value={query} onChange={(event) => setQuery(event.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground" />
    {projectsError && <p role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-sm text-destructive-text">{projectsError}<Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Retry</Button></p>}
    <div className="mt-3 max-h-72 space-y-1 overflow-y-auto" aria-busy={pendingFirst || sending}>
      {pinned && <section ref={pinnedBox} tabIndex={-1} aria-label="Selected session" className="space-y-1 outline-none">
        <h3 className="px-3 pt-2 text-xs font-semibold text-muted-foreground">{sending ? "Selecting…" : "Selected session"}</h3>
        {row(pinned.project, pinned.thread)}
      </section>}
      {lookupState === "pending" && <p role="status" className="text-sm text-muted-foreground">Looking up…</p>}
      {lookupState === "failed" && <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive-text">Unable to look up this id.
        <Button variant="outline" size="sm" onClick={() => setLookupAttempt((value) => value + 1)}>Retry</Button></p>}
      {matchingId.length > 0 && <section aria-label="Matching id" className="space-y-1">
        <h3 className="px-3 pt-2 text-xs font-semibold text-muted-foreground">Matching id</h3>
        {matchingId.map((thread) => row(projectName.get(thread.projectId) ?? "Unknown project", thread))}
      </section>}
      {rendered}
      {!pendingFirst && !searching && !anyRow && !pinned && lookupState !== "pending" && lookupState !== "failed" && !projectsError && <p className="text-sm text-muted-foreground">{needle ? "No matching sessions." : "No sessions."}</p>}
      {pendingFirst && !projectsError && <p role="status" className="text-sm text-muted-foreground">Loading sessions…</p>}
      {searching && !pendingFirst && <p role="status" className="text-sm text-muted-foreground">Searching…</p>}
    </div>
  </dialog>;
}
