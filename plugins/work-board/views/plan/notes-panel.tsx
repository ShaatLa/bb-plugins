import { useState } from "react";
import { ActorLabel } from "../../components/thread-chip.js";
import type { PlanNote } from "../../shared/contract.js";
import type { TextSpan } from "../../shared/plan-anchor.js";
import { noteKindLabel, noteLabel, type PlanNoteState } from "../../shared/plan-notes.js";
import type { Outcome } from "./notes-data.js";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { GeneralNoteButton } from "./review-actions.js";
import { cn } from "@/lib/utils";

const STATE_LABELS: Record<PlanNoteState, string> = { draft: "Draft", sent: "Sent", addressed: "Addressed", resolved: "Resolved" };
const STATE_TONES: Record<PlanNoteState, string> = {
  draft: "text-muted-foreground",
  sent: "border-warning/40 text-warning",
  addressed: "border-success/40 text-success",
  resolved: "text-muted-foreground",
};
const KIND_ICONS = { comment: ["MessageSquare", "File"], remove: ["Trash2", "X"], general: ["MessageCircle", "File"] } as const;

const chip = "inline-flex shrink-0 items-center rounded-full border border-border px-1.5 py-px text-2xs font-medium";

/** Placed notes by position in the text, then the ones whose quote is gone, then general ones; by number when positions are unknown. */
export function sortNotes(notes: readonly PlanNote[], placements: ReadonlyMap<string, TextSpan | null> | null): PlanNote[] {
  const rank = (note: PlanNote) => (note.kind === "general" ? 2 : placements?.get(note.id) ? 0 : placements ? 1 : 0);
  return [...notes].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank) return byRank;
    if (rank(a) === 0 && placements) return placements.get(a.id)!.start - placements.get(b.id)!.start || a.number - b.number;
    return a.number - b.number;
  });
}

/** What the list needs of the owner's note actions; plan notes and Recap notes both provide it. */
export interface NoteActions {
  update: (noteId: string, body: string) => Promise<Outcome>;
  remove: (noteId: string) => Promise<Outcome>;
  setState: (noteId: string, state: "resolved" | "draft") => Promise<Outcome>;
}
type Actions = NoteActions;

/** How the notes are named: plan notes are N1 on a plan version, Recap notes are R1 on a Recap revision. */
export interface NoteVocabulary {
  label: (number: number) => string;
  /** The prefix of a version or revision number: `v` or `r`. */
  unit: string;
  /** The text the note is made on: `plan` or `Recap`. */
  subject: string;
}
export const PLAN_VOCABULARY: NoteVocabulary = { label: noteLabel, unit: "v", subject: "plan" };

function noteReference(note: PlanNote, vocabulary: NoteVocabulary): string {
  return vocabulary.unit === "r" && note.exact ? `note on “${note.exact}”` : vocabulary.label(note.number);
}

function NoteBodyEditor({ note, actions, vocabulary, onDone }: { note: PlanNote; actions: Actions; vocabulary: NoteVocabulary; onDone: () => void }) {
  const [text, setText] = useState(note.body);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const optional = note.kind === "remove";
  const save = async () => {
    setBusy(true);
    const result = await actions.update(note.id, text);
    setBusy(false);
    if (result.ok) onDone();
    else setError(result.message);
  };
  return (
    <div className="mt-1.5 space-y-1.5">
      <Textarea
        aria-label={optional ? `Reason for ${noteReference(note, vocabulary)} (optional)` : `Text of ${noteReference(note, vocabulary)}`}
        autoFocus
        rows={3}
        value={text}
        placeholder={optional ? "Reason (optional)" : undefined}
        disabled={busy}
        className="min-h-16 text-xs"
        onChange={(event) => setText(event.target.value)}
      />
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-1.5">
        <Button type="button" size="sm" className="h-6 px-2 text-2xs" disabled={busy || (!optional && text.trim() === "")} onClick={() => void save()}>Save</Button>
        <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-2xs" disabled={busy} onClick={onDone}>Cancel</Button>
      </div>
    </div>
  );
}

function NoteItem({
  note,
  span,
  known,
  readOnly,
  editing,
  actions,
  onEdit,
  vocabulary,
  onJump,
  onHover,
}: {
  note: PlanNote;
  vocabulary: NoteVocabulary;
  span: TextSpan | null | undefined;
  /** Whether the positions are known at all (the body is on screen). */
  known: boolean;
  readOnly: boolean;
  editing: boolean;
  actions: Actions;
  onEdit: (editing: boolean) => void;
  onJump: (noteId: string) => void;
  onHover: (noteId: string | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [kindIcon, kindFallback] = KIND_ICONS[note.kind];
  const overview = vocabulary.unit === "r";
  const reference = noteReference(note, vocabulary);
  const unanchored = known && note.kind !== "general" && !span;
  const act = async (call: () => Promise<Outcome>) => {
    const result = await call();
    setError(result.ok ? null : result.message);
  };
  const head = (
    <>
      {!overview ? <span className="shrink-0 font-semibold">{reference}</span> : null}
      <Icon name={kindIcon} fallback={kindFallback} className="mt-px size-3 shrink-0 text-muted-foreground" aria-label={noteKindLabel(note.kind)} />
      {note.exact ? <span className={cn("min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]", overview ? "line-clamp-2" : "line-clamp-1")} title={note.exact}>“{note.exact}”</span> : <span className="flex-1 text-muted-foreground">General note</span>}
    </>
  );
  const quoteClass = cn("flex w-full items-start gap-1.5", overview && "border-l-2 border-border pl-2");
  const metadata = !overview || note.state !== "draft" || unanchored || note.kind === "remove" || note.authorKind === "thread" ? (
    <div className={cn("flex flex-wrap items-center gap-1", !overview && "mt-1")}>
      {!overview || note.state !== "draft" ? <span className={cn(chip, STATE_TONES[note.state])}>{STATE_LABELS[note.state]}</span> : null}
      {unanchored ? <span className={cn(chip, "text-muted-foreground")} title={`The quoted text is not in this ${vocabulary.unit === "v" ? "version" : "revision"} (the note was made on ${vocabulary.unit}${note.madeOnVersion})`}>Unanchored</span> : null}
      {note.kind === "remove" ? <span className="text-2xs text-muted-foreground">Remove this</span> : null}
      {!overview || note.authorKind === "thread" ? <span className="text-2xs text-muted-foreground">by <ActorLabel name={note.authorKind === "thread" ? note.authorName : "You"} threadId={note.authorThread} /></span> : null}
    </div>
  ) : null;
  const canEdit = note.state === "draft" && note.authorKind === "person";
  return (
    <li
      data-note={note.number}
      className={cn("rounded-md border border-border bg-card p-2 text-xs", overview && "space-y-2")}
      onMouseEnter={() => onHover(note.id)}
      onMouseLeave={() => onHover(null)}
    >
      {note.kind !== "general" && !unanchored ? (
        <button type="button" aria-label={overview ? `Show quoted passage: ${note.exact}` : `Show ${reference} in the ${vocabulary.subject}`} className={cn(quoteClass, "text-left")} onClick={() => onJump(note.id)} onFocus={() => onHover(note.id)} onBlur={() => onHover(null)}>
          {head}
        </button>
      ) : (
        <div className={quoteClass}>{head}</div>
      )}
      {!overview ? metadata : null}
      {editing ? (
        <NoteBodyEditor note={note} actions={actions} vocabulary={vocabulary} onDone={() => onEdit(false)} />
      ) : note.body ? (
        <p className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", !overview && "mt-1.5")}>{note.body}</p>
      ) : null}
      {note.reply ? (
        <div className="mt-1.5 border-l-2 border-border pl-2">
          <p className="text-2xs text-muted-foreground">
            <ActorLabel name={note.replyBy ?? "Agent"} />
            {note.addressedInVersion ? ` · addressed in ${vocabulary.unit}${note.addressedInVersion}` : " · replied"}
          </p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{note.reply}</p>
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-1 text-destructive">{error}</p> : null}
      <div className={cn("empty:hidden", overview && "flex flex-wrap items-center justify-between gap-2")}>
        {overview ? metadata : null}
        {!readOnly && !editing && (canEdit || note.state === "addressed" || note.state === "resolved") ? (
          <div className={cn("flex flex-wrap gap-1.5", overview ? "ml-auto" : "mt-1.5")}>
            {canEdit ? (
              <>
                <Button type="button" size="sm" variant={overview ? "outline" : "ghost"} className={cn("h-6 px-2 text-2xs", overview && "text-muted-foreground")} aria-label={`Edit ${reference}`} onClick={() => onEdit(true)}>Edit</Button>
                <Button type="button" size="sm" variant={overview ? "outline" : "ghost"} className={cn("h-6 px-2 text-2xs", overview && "text-muted-foreground")} aria-label={`Delete ${reference}`} onClick={() => void act(() => actions.remove(note.id))}>Delete</Button>
              </>
            ) : null}
            {note.state === "addressed" ? (
              <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-2xs" aria-label={`Resolve ${reference}`} onClick={() => void act(() => actions.setState(note.id, "resolved"))}>Resolve</Button>
            ) : null}
            {note.state === "addressed" || note.state === "resolved" ? (
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-2xs" aria-label={`Reopen ${reference}`} onClick={() => void act(() => actions.setState(note.id, "draft"))}>Reopen</Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

/** The notes of a plan: drafts to send first, then the sent and answered ones, with the owner's actions on them. */
export function PlanNotesList({
  notes,
  placements,
  readOnly,
  editingId,
  onEditingChange,
  actions,
  onJump,
  onHover,
  onAddGeneral,
  vocabulary = PLAN_VOCABULARY,
}: {
  notes: readonly PlanNote[];
  placements: ReadonlyMap<string, TextSpan | null> | null;
  readOnly: boolean;
  editingId: string | null;
  onEditingChange: (noteId: string | null) => void;
  actions: Actions;
  onJump: (noteId: string) => void;
  onHover: (noteId: string | null) => void;
  /** Without it the list has no general notes (a Recap note is always on a passage). */
  onAddGeneral?: (body: string) => Promise<string | null>;
  vocabulary?: NoteVocabulary;
}) {
  if (notes.length === 0)
    return readOnly ? (
      <p className="text-xs text-muted-foreground">No notes.</p>
    ) : (
      <p className="text-xs text-muted-foreground">
        Select text in the {vocabulary.subject} to comment on it{onAddGeneral ? <>, or <GeneralNoteButton inline onAdd={onAddGeneral} /></> : "."}
      </p>
    );
  // The owner's own drafts wait to be sent; a reviewer thread's drafts are shown with the others and are not the owner's to send.
  const drafts = notes.filter((note) => note.state === "draft" && note.authorKind === "person");
  const others = notes.filter((note) => note.state !== "draft" || note.authorKind !== "person");
  const overview = vocabulary.unit === "r";
  const both = drafts.length > 0 && others.length > 0;
  const group = (items: readonly PlanNote[], label: string | null) =>
    items.length === 0 ? null : (
      <div className={overview ? "space-y-2" : "space-y-1.5"}>
        {label ? <h3 className="text-xs font-medium text-muted-foreground">{label}</h3> : null}
        <ul aria-label={label ?? "Notes"} className={overview ? "space-y-2" : "space-y-1.5"}>
          {sortNotes(items, placements).map((note) => (
            <NoteItem
              key={note.id}
              note={note}
              span={placements?.get(note.id)}
              known={placements !== null}
              readOnly={readOnly}
              editing={editingId === note.id}
              actions={actions}
              onEdit={(editing) => onEditingChange(editing ? note.id : null)}
              onJump={onJump}
              onHover={onHover}
              vocabulary={vocabulary}
            />
          ))}
        </ul>
      </div>
    );
  return (
    <div role="group" aria-label={`${vocabulary.subject === "plan" ? "Plan" : vocabulary.subject} notes`} className={overview ? "space-y-4" : "space-y-3"}>
      {group(drafts, overview ? (both ? "Drafts" : null) : `Drafts to send (${drafts.length})`)}
      {group(others, overview ? (both ? "Sent" : null) : drafts.length > 0 ? "Sent and answered" : null)}
    </div>
  );
}
