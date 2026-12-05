import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PlanNote, PlanRecap, RecapNote } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import type { RecapDiffPart } from "../../shared/recap-diff.js";
import { buildAnchor, fold, markdownPlainText, resolveAnchor } from "../../shared/plan-anchor.js";
import { foldedSpanOf, partRangesOf, partsHoldingNotes, recapNoteLabel } from "../../shared/recap-notes.js";
import { useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { highlightCss, paintHighlight, rangeOfFolded, textNodesOf, useBodyText } from "./anchors.js";
import { PERSON_AUTHOR } from "./data.js";
import { PART_ATTR } from "./recap-diff.js";
import { usePlacements } from "./notes-data.js";
import { PlanNotesList, sortNotes, type NoteActions, type NoteVocabulary } from "./notes-panel.js";
import { CommentPopover, SelectionToolbar, useBodySelection, type Selected } from "./selection-toolbar.js";

export const RECAP_VOCABULARY: NoteVocabulary = { label: recapNoteLabel, unit: "r", subject: "Overview" };

/**
 * A Recap note in the shape the shared note list reads. Only the owner writes Recap notes, so every note is the owner's; a Recap has no
 * headings and no general notes.
 */
export const asListNote = (note: RecapNote): PlanNote => ({
  id: note.id,
  taskId: note.taskId,
  number: note.number,
  kind: note.kind,
  exact: note.exact,
  prefix: note.prefix,
  suffix: note.suffix,
  headingPath: null,
  madeOnVersion: note.madeOnRevision,
  body: note.body,
  state: note.state,
  sentInVersion: note.sentInRevision,
  sentAt: note.sentAt,
  reply: note.reply,
  replyBy: note.replyBy,
  repliedAt: note.repliedAt,
  addressedInVersion: note.addressedInRevision,
  authorName: note.authorName,
  authorKind: "person",
  authorThread: null,
  createdAt: note.createdAt,
  updatedAt: note.updatedAt,
});

/** The Recap notes of a task and the token of its drafts, live on `tasks:changed`. */
export function useRecapNotes(taskId: string, revision: number | undefined) {
  return useTasksQuery(async (rpc) => await rpc.call("listRecapNotes", { taskId }), ["tasks:changed"], [taskId, revision], { enabled: revision !== undefined, relevantTaskIds: [taskId] });
}

/** The owner's calls on Recap notes; refusals and failures come back as a message instead of throwing. */
function useRecapNoteActions(taskId: string, refresh: () => void) {
  const rpc = useTasksRpc();
  type Failure = { ok: false; message: string; code?: string };
  async function run<T extends { ok: boolean }, R extends object>(call: () => Promise<T>, done: (result: Extract<T, { ok: true }>) => R): Promise<({ ok: true } & R) | Failure> {
    try {
      const result = await call();
      if (!result.ok) {
        const { message, code } = (result as unknown as { error: { message: string; code: string } }).error;
        return { ok: false, message, code };
      }
      return { ok: true, ...done(result as Extract<T, { ok: true }>) };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    } finally {
      refresh();
    }
  }
  return {
    create: (input: { kind: "comment" | "remove"; exact: string; prefix: string; suffix: string; revision: number; body: string }) =>
      run(() => rpc.call("createRecapNote", { ...input, taskId, authorName: PERSON_AUTHOR.name }), (result) => ({ note: result.note })),
    update: (noteId: string, body: string) => run(() => rpc.call("updateRecapNote", { noteId, body }), () => ({})),
    remove: (noteId: string) => run(() => rpc.call("deleteRecapNote", { noteId }), () => ({})),
    setState: (noteId: string, state: "resolved" | "draft") => run(() => rpc.call("setRecapNoteState", { noteId, state }), () => ({})),
  };
}

/** What the owner's «Нужны правки» sends: the drafts in Recap order, with the token that stands for exactly this set. */
export interface RecapDrafts {
  count: number;
  /** Anchored drafts by their place in the text on screen, then Unanchored ones by number. */
  orderedIds: string[];
  token: string;
}

/**
 * Notes on the text of a Recap block: the selection toolbar and comment popover, highlights, and the notes list. `bodyRef` goes on the
 * element that holds the rendered Recap text only (never on its buttons), so the plain text anchors are matched against is the Recap's.
 * `active` is whether the text can be selected now (it is not while folded); notes are still placed while it is not.
 */
export function useRecapAnnotations({ taskId, recap, noteQuery: query, readOnly, active, onStale, parts = null }: { taskId: string; recap: PlanRecap | null | undefined; noteQuery: ReturnType<typeof useRecapNotes>; readOnly: boolean; active: boolean; onStale: () => void; /** The diff on screen, when there is one: notes are placed on its current text and the parts holding them open. */ parts?: readonly RecapDiffPart[] | null }): {
  bodyRef: RefObject<HTMLDivElement | null>;
  drafts: RecapDrafts;
  /** Indexes of the unchanged parts of the diff that hold a note's passage; they stay open. */
  openParts: ReadonlySet<number>;
  notesPanel: ReactNode;
  floating: ReactNode;
  styles: ReactNode;
} {
  const hasBody = Boolean(recap?.body);
  const bodyRef = useRef<HTMLDivElement>(null);
  const revision = recap?.revision ?? 0;
  const listNotes = useMemo(() => (query.data?.notes ?? []).map(asListNote), [query.data]);
  const bodyText = useBodyText(bodyRef, `${revision}:${recap?.body?.length ?? 0}`);
  // Placement, order and the Unanchored state are judged on the whole current text of the Recap, the text the store and the CLI use, whatever
  // is on screen. The page only supplies a range to paint for a passage that is already placed there; it never decides a placement.
  const projection = useMemo(() => fold(markdownPlainText(recap?.body ?? "")), [recap?.body]);
  const placements = usePlacements(listNotes, projection.source, hasBody, true);
  const partRanges = useMemo(() => (recap?.body && parts ? partRangesOf(recap.body, parts) : null), [recap?.body, parts]);
  const openParts = useMemo(
    () => (parts && recap?.body ? partsHoldingNotes(recap.body, parts, (query.data?.notes ?? []).filter((note) => note.state !== "resolved")) : new Set<number>()),
    [parts, recap?.body, query.data],
  );
  /** The ranges on the page for a note placed in the whole text: one per shown part of a diff, or one for the whole body. */
  const rangesOf = (noteId: string): Range[] => {
    const root = bodyRef.current;
    const note = listNotes.find((candidate) => candidate.id === noteId);
    const span = note?.exact != null && placements?.get(noteId) ? foldedSpanOf(projection, { exact: note.exact, prefix: note.prefix ?? "", suffix: note.suffix ?? "" }) : null;
    if (!root || !span) return [];
    if (!parts) {
      const range = rangeOfFolded(root, projection.folded, span.start, span.end);
      return range ? [range] : [];
    }
    if (!partRanges || !recap?.body) return [];
    return partRanges.flatMap((part, index) => {
      const element = part && span.start < part.end && span.end > part.start ? root.querySelector(`[${PART_ATTR}="${index}"]`) : null;
      if (!part || !element) return [];
      const expected = fold(markdownPlainText(parts[index]!.text)).folded;
      const range = rangeOfFolded(element, expected, Math.max(span.start, part.start) - part.start, Math.min(span.end, part.end) - part.start);
      if (!range) return [];
      return textNodesOf(element).flatMap((node) => {
        if (!range.intersectsNode(node)) return [];
        const piece = element.ownerDocument.createRange();
        piece.setStart(node, node === range.startContainer ? range.startOffset : 0);
        piece.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
        return piece.collapsed ? [] : [piece];
      });
    });
  };
  const actions = useRecapNoteActions(taskId, query.refresh);
  const canAnnotate = hasBody && active && !readOnly;
  const [selected, clearSelected] = useBodySelection(bodyRef, canAnnotate, [], [], true);
  const [pending, setPending] = useState<Selected | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pulse, setPulse] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  /** Placed notes the page cannot show a highlight for (their text is rendered differently from the Recap's); they stay placed, listed and sent. */
  const [unpainted, setUnpainted] = useState<string[]>([]);
  const activeNote = pulse ?? hovered;

  // One highlight pair per block: the Plan card and the Plan tab can show the same Recap at once, and a name is global to the page.
  const suffix = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const names = { normal: `wb-recap-note-${suffix}`, active: `wb-recap-note-active-${suffix}` };
  useEffect(() => {
    const open = listNotes.filter((note) => note.state !== "resolved" && placements?.get(note.id));
    const found = open.map((note) => [note, rangesOf(note.id)] as const);
    paintHighlight(names.normal, found.flatMap(([, ranges]) => ranges));
    const lost = found.filter(([, ranges]) => ranges.length === 0).map(([note]) => note.id);
    setUnpainted((before) => (before.join() === lost.join() ? before : lost));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listNotes, placements, bodyText, openParts, names.normal]);
  useEffect(() => {
    paintHighlight(names.active, activeNote ? rangesOf(activeNote) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeNote, placements, bodyText, openParts, names.active]);
  useEffect(() => () => {
    paintHighlight(names.normal, []);
    paintHighlight(names.active, []);
  }, [names.normal, names.active]);
  useEffect(() => {
    if (pulse === null) return;
    const timer = window.setTimeout(() => setPulse(null), 1600);
    return () => window.clearTimeout(timer);
  }, [pulse]);

  const stale = (text: string, code?: string) => {
    setMessage(text);
    if (code === "stale_recap") onStale();
  };
  const create = async (kind: "comment" | "remove", found: Selected, body: string) => {
    // The note is made on the whole current text, not on what happens to be on screen: the selection must be placed there, and its quote and
    // context are taken from there. A passage that repeats without its own context is refused here as the store refuses it.
    const span = resolveAnchor(projection, found.anchor, { strict: true });
    const anchor = span ? buildAnchor(projection.source, span.start, span.end) : null;
    if (!anchor) {
      // Two different refusals: the passage is not in the text notes are read from (it is rendered differently from its Markdown), or it is
      // there more than once and its surroundings do not tell which one is meant.
      const wanted = fold(found.anchor.exact).folded;
      const message = wanted && projection.folded.includes(wanted)
        ? "This passage occurs more than once in the Overview and its surroundings do not tell which: select a longer one"
        : "This passage is not in the text notes are placed on (a link, an entity or other markup renders it differently from the Overview's source): select nearby plain text instead";
      setMessage(message);
      return { ok: false as const, message, code: wanted && projection.folded.includes(wanted) ? "ambiguous_quote" : "quote_not_found" };
    }
    const result = await actions.create({ kind, body, exact: anchor.exact, prefix: anchor.prefix, suffix: anchor.suffix, revision });
    if (!result.ok) stale(result.message, result.code);
    return result;
  };
  const pickKind = async (kind: "comment" | "remove") => {
    if (!selected) return;
    clearSelected();
    if (kind === "comment") return setPending(selected);
    // A removal needs no text; its reason is optional and is asked in the list right away.
    const result = await create("remove", selected, "");
    if (result.ok) setEditingId(result.note.id);
  };
  const addComment = async (body: string) => {
    if (!pending) return null;
    const result = await create("comment", pending, body);
    if (!result.ok) return result.message;
    setPending(null);
    return null;
  };
  const jump = (noteId: string) => {
    const range = rangesOf(noteId)[0];
    if (!range) return;
    range.startContainer.parentElement?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setPulse(noteId);
  };

  const drafts = useMemo<RecapDrafts>(() => {
    const own = listNotes.filter((note) => note.state === "draft");
    return { count: own.length, orderedIds: sortNotes(own, placements).map((note) => note.id), token: query.data?.token ?? "" };
  }, [listNotes, placements, query.data?.token]);

  const noteActions: NoteActions = actions;
  const notesPanel = listNotes.length > 0 || message ? (
    <section aria-label="Overview notes" data-testid="recap-notes" className="mt-4 space-y-2 border-t border-border pt-2">
      <h4 className="text-xs font-medium text-muted-foreground">Notes{drafts.count ? ` · ${drafts.count} draft${drafts.count === 1 ? "" : "s"}` : ""}</h4>
      {message ? <p role="alert" className="text-xs text-destructive">{message}</p> : null}
      {unpainted.length > 0 ? <p data-testid="recap-unpainted" className="text-xs text-muted-foreground">{`${unpainted.length === 1 ? "One note" : `${unpainted.length} notes`} cannot be highlighted on this page because the quoted text renders differently. ${unpainted.length === 1 ? "It is" : "They are"} still placed, listed and sent.`}</p> : null}
      <PlanNotesList
        notes={listNotes}
        placements={placements}
        readOnly={readOnly}
        editingId={editingId}
        onEditingChange={setEditingId}
        actions={noteActions}
        onJump={jump}
        onHover={setHovered}
        vocabulary={RECAP_VOCABULARY}
      />
    </section>
  ) : null;
  const floating = (
    <>
      {selected && !pending && canAnnotate ? <SelectionToolbar selected={selected} onPick={(kind) => void pickKind(kind)} onClose={clearSelected} /> : null}
      {pending ? <CommentPopover quote={pending.anchor.exact} at={pending} onAdd={addComment} onCancel={() => setPending(null)} /> : null}
    </>
  );
  return { bodyRef, drafts, openParts, notesPanel, floating, styles: <style>{highlightCss(names.normal, names.active)}</style> };
}
