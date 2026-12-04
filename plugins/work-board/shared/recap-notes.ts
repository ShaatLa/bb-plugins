// Pure logic for the owner's notes on a Recap: kinds, order, the texts sent to the agent and the consistency rules of a stored note.
// Plan notes' vocabulary (states, bounds, quote line) is reused; a Recap note differs in its R-number, its revision (not a plan version)
// and in having no general kind and no heading. No I/O, so the server, the CLI, the archive and the UI bundle can import it.
import { fold, markdownPlainText, resolveAnchor, type FoldedText } from "./plan-anchor";
import { FEEDBACK_QUOTE_MAX, PLAN_NOTE_BODY_MAX, PLAN_NOTE_CONTEXT_MAX, PLAN_NOTE_QUOTE_MAX, quoteLine, type PlanNoteState } from "./plan-notes";
import { taskPlanMarkdownLink } from "./task-link";

/** The archive version that carries `recapNotes`: v36, the next one after the Recap diff's v35. */
export const RECAP_NOTES_ARCHIVE_VERSION = 36;
export const RECAP_NOTE_KINDS = ["comment", "remove"] as const;
export type RecapNoteKind = (typeof RECAP_NOTE_KINDS)[number];

/** A note as the builders and the validator read it; the stored note has more. */
export interface RecapNoteLike {
  number: number;
  kind: RecapNoteKind;
  exact: string;
  prefix: string;
  suffix: string;
  madeOnRevision: number;
  body: string;
  state: PlanNoteState;
  sentInRevision?: number | null;
  addressedInRevision?: number | null;
  reply?: string | null;
  replyBy?: string | null;
}

export const recapNoteLabel = (number: number) => `R${number}`;

/** `R3`, `r3` or `3` → 3; null for anything else. */
export function parseRecapNoteNumber(text: string): number | null {
  const match = /^[Rr]?(\d{1,9})$/.exec(text.trim());
  const number = match ? Number(match[1]) : NaN;
  return number >= 1 ? number : null;
}

export const recapNoteKindLabel = (kind: RecapNoteKind) => (kind === "comment" ? "Comment" : "Remove");

export type RecapPlacement = "anchored" | "unanchored";

/** Notes in Recap order: placed ones by position in the text, then the ones whose quote is gone or ambiguous, by number. Ties by number. */
export function orderRecapNotes<T extends RecapNoteLike>(notes: readonly T[], recapBody: string): Array<{ note: T; placement: RecapPlacement }> {
  const text = fold(markdownPlainText(recapBody));
  const placed: Array<{ note: T; start: number }> = [];
  const lost: T[] = [];
  for (const note of notes) {
    const span = resolveAnchor(text, { exact: note.exact, prefix: note.prefix, suffix: note.suffix }, { strict: true });
    if (span) placed.push({ note, start: span.start });
    else lost.push(note);
  }
  return [
    ...placed.sort((a, b) => a.start - b.start || a.note.number - b.note.number).map(({ note }) => ({ note, placement: "anchored" as const })),
    ...lost.sort((a, b) => a.number - b.number).map((note) => ({ note, placement: "unanchored" as const })),
  ];
}

/** A note's passage as indexes into the folded whole current text of the Recap (the text the store and the CLI place notes on), or null when it has no unique place. */
export function foldedSpanOf(text: FoldedText, note: Pick<RecapNoteLike, "exact" | "prefix" | "suffix">): { start: number; end: number } | null {
  const span = resolveAnchor(text, { exact: note.exact, prefix: note.prefix, suffix: note.suffix }, { strict: true });
  if (!span) return null;
  const start = text.offsets.findIndex((offset) => offset >= span.start);
  let end = start;
  while (end < text.offsets.length && text.offsets[end]! < span.end) end++;
  return start === -1 || end <= start ? null : { start, end };
}

/**
 * Where each part of a diff lies in the folded whole current text of the Recap (null for a removed part), or null when the parts do not add
 * up to that text, so no position is guessed.
 */
export function partRangesOf(body: string, parts: ReadonlyArray<{ kind: string; text: string }>): Array<{ start: number; end: number } | null> | null {
  let at = 0;
  const ranges = parts.map((part) => {
    if (part.kind === "removed") return null;
    const range = { start: at, end: at + fold(markdownPlainText(part.text)).folded.length };
    at = range.end;
    return range;
  });
  return at === fold(markdownPlainText(body)).folded.length ? ranges : null;
}

/**
 * The indexes of the unchanged parts that hold a note's passage; placed on the whole Recap, like everywhere else. When the parts cannot be
 * laid over the whole text, every unchanged part is returned (all open), never a guess.
 */
export function partsHoldingNotes(body: string, parts: ReadonlyArray<{ kind: string; text: string }>, notes: ReadonlyArray<Pick<RecapNoteLike, "exact" | "prefix" | "suffix">>): Set<number> {
  const ranges = partRangesOf(body, parts);
  if (!ranges) return new Set(parts.flatMap((part, index) => (part.kind === "same" ? [index] : [])));
  const text = fold(markdownPlainText(body));
  const held = new Set<number>();
  for (const note of notes) {
    const span = foldedSpanOf(text, note);
    if (!span) continue;
    ranges.forEach((range, index) => {
      if (range && span.start < range.end && span.end > range.start) held.add(index);
    });
  }
  return held;
}

export interface RenderRecapNoteOptions {
  /** The card the note belongs to; the command a cut text points to is built from it, never found and replaced in the text. */
  taskKey: string;
  /** Adds the state to the first line and the agent's reply below (`plan recap-notes --all`). */
  detail?: boolean;
  /** Cuts the note's text and the quote to fit a message; the full text stays in the CLI and on the card. */
  bodyMax?: number;
  /** Prints the whole quote (as one line) and the whole text: the human reading of `plan recap-notes`, independent of message limits. */
  full?: boolean;
}

export function renderRecapNote(note: RecapNoteLike, placement: RecapPlacement, options: RenderRecapNoteOptions): string {
  const head = [recapNoteLabel(note.number), recapNoteKindLabel(note.kind)];
  if (placement === "unanchored") head.push(`unanchored (made on r${note.madeOnRevision})`);
  if (options.detail) head.push(note.state === "addressed" && note.addressedInRevision ? `addressed in r${note.addressedInRevision}` : note.state);
  const lines = [head.join(" · "), `> ${options.full ? note.exact.replace(/\s+/g, " ").trim() : quoteLine(note.exact)}`];
  const body = note.body.trim();
  const cut = !options.full && options.bodyMax !== undefined && body.length > options.bodyMax;
  if (body) lines.push(cut ? `${body.slice(0, options.bodyMax)}… (cut; the full text: ${recapNotesCommand(options.taskKey)})` : body);
  if (options.detail && note.reply) lines.push(`Reply${note.replyBy ? ` from ${note.replyBy}` : ""}: ${note.reply.trim()}`);
  return lines.join("\n");
}

export const recapNotesCommand = (taskKey: string, all = false) => `bb work-board plan recap-notes ${taskKey}${all ? " --all" : ""}`;
export const recapReplyCommand = (taskKey: string) => `bb work-board plan recap-reply ${taskKey} R1 --body "what changed, or why not" --addressed`;

/** The most characters of notes a message carries; the rest is named and read from the CLI. */
export const RECAP_NOTICE_NOTES_MAX = 6000;
/** One note's text is cut here inside a message. */
export const RECAP_NOTICE_BODY_MAX = 1500;

/**
 * The notes block of the changes-requested message and the header of `plan recap-notes`: every note in Recap order with its R-number,
 * kind, original quote and text. When the whole would exceed the budget the remaining notes are named by number with the command that
 * reads them, so a message stays bounded while every note stays readable on the card and in the CLI.
 */
export function buildRecapNotesBlock(input: { taskKey: string; revision: number; notes: ReadonlyArray<{ note: RecapNoteLike; placement: RecapPlacement }>; detail?: boolean; budget?: number; /** Every note whole, nothing cut or left out (the CLI's reading); the notification bounds do not apply. */ full?: boolean }): string {
  const { taskKey, revision, notes } = input;
  const budget = input.full ? Infinity : input.budget ?? RECAP_NOTICE_NOTES_MAX;
  const shown: string[] = [];
  let used = 0;
  let index = 0;
  for (; index < notes.length; index++) {
    const { note, placement } = notes[index]!;
    const text = renderRecapNote(note, placement, { taskKey, detail: input.detail, bodyMax: RECAP_NOTICE_BODY_MAX, full: input.full });
    if (shown.length > 0 && used + text.length > budget) break;
    shown.push(text);
    used += text.length;
  }
  const rest = notes.slice(index).map(({ note }) => recapNoteLabel(note.number));
  return [
    `Overview notes on r${revision} (${notes.length}), in Overview order:`,
    "",
    shown.join("\n\n"),
    ...(rest.length ? ["", `${rest.length} more not shown here (${rest.join(", ")}): read all of them with \`${recapNotesCommand(taskKey)}\``] : []),
  ].join("\n");
}

/** What the recipient of the notes does with them; the notice carries these lines after the notes. */
export function recapNotesHandoffLines(taskKey: string): string[] {
  return [
    `Read the notes: ${recapNotesCommand(taskKey)}`,
    `Answer each one after you update the Overview: ${recapReplyCommand(taskKey)}`,
    `Overview: ${taskPlanMarkdownLink(taskKey)}`,
  ];
}

/** The card-history line for a batch of sent notes. */
export const recapNotesHistoryText = (revision: number, notes: ReadonlyArray<{ number: number }>) =>
  `${notes.length} Overview note${notes.length === 1 ? "" : "s"} sent on r${revision}: ${notes.map((note) => recapNoteLabel(note.number)).join(", ")}`;

/**
 * The consistency rules of stored notes, shared by the store's restore and the archive contract. `revision` is the Recap revision of the
 * card the notes belong to. Returns the first problem, or null.
 */
export function recapNoteRecordProblem(
  notes: ReadonlyArray<RecapNoteLike & { id: string; sentAt: string | null; repliedAt: string | null; authorName: string }>,
  revision: number,
): string | null {
  const numbers = new Set<number>();
  const ids = new Set<string>();
  for (const note of notes) {
    const label = recapNoteLabel(note.number);
    if (numbers.has(note.number)) return `Overview note number ${label} appears twice`;
    if (ids.has(note.id)) return `Overview note ${note.id} appears twice`;
    numbers.add(note.number);
    ids.add(note.id);
    if (!(RECAP_NOTE_KINDS as readonly string[]).includes(note.kind)) return `${label} has an unknown kind`;
    if (note.exact.trim() === "" || note.exact.length > PLAN_NOTE_QUOTE_MAX) return `${label} needs a quote of 1–${PLAN_NOTE_QUOTE_MAX} characters`;
    if (note.prefix.length > PLAN_NOTE_CONTEXT_MAX || note.suffix.length > PLAN_NOTE_CONTEXT_MAX) return `${label} has too long a context`;
    if (note.body.length > PLAN_NOTE_BODY_MAX || (note.reply?.length ?? 0) > PLAN_NOTE_BODY_MAX) return `${label} has too long a text`;
    if (note.kind === "comment" && note.body.trim() === "") return `${label} is a comment and needs text`;
    if (note.authorName.trim() === "") return `${label} has no author`;
    if (note.madeOnRevision < 1 || note.madeOnRevision > revision) return `${label} was made on r${note.madeOnRevision}, which the Overview does not have (it is r${revision})`;
    const sent = note.sentInRevision ?? null;
    const addressed = note.addressedInRevision ?? null;
    const sentFields = (sent === null ? 0 : 1) + (note.sentAt === null ? 0 : 1);
    if (sentFields === 1) return `${label} has a partial send record`;
    if (sent !== null && (sent < note.madeOnRevision || sent > revision)) return `${label} was sent on r${sent}, which does not fit its revisions`;
    if (note.state === "draft" && (sent !== null || addressed !== null)) return `${label} is a draft and has a send or answer record`;
    if (note.state === "sent" && (sent === null || addressed !== null)) return `${label} is sent and needs exactly a send record`;
    if (note.state === "addressed" && (sent === null || addressed === null)) return `${label} is addressed and needs a send and an answer record`;
    if (note.state === "resolved" && sent === null) return `${label} is resolved but was never sent`;
    if (addressed !== null && (sent === null || addressed < sent || addressed > revision)) return `${label} was addressed on r${addressed}, which does not fit its revisions`;
    if ((note.reply ?? null) === null ? note.replyBy != null || note.repliedAt !== null : note.replyBy == null || note.repliedAt === null) return `${label} has a partial reply record`;
    if (note.state !== "draft" && (note.reply ?? null) === null && addressed !== null) return `${label} is addressed without a reply`;
  }
  return null;
}

export { FEEDBACK_QUOTE_MAX };
