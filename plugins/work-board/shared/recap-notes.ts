// The owner's notes on saved Overviews: what export and import need to read and check them. No I/O.
import { PLAN_NOTE_BODY_MAX, PLAN_NOTE_CONTEXT_MAX, PLAN_NOTE_QUOTE_MAX, type PlanNoteState } from "./plan-notes";

/** The archive version that carries `recapNotes`: v36, the next one after the Recap diff's v35. */
export const RECAP_NOTES_ARCHIVE_VERSION = 36;
export const RECAP_NOTE_KINDS = ["comment", "remove"] as const;
export type RecapNoteKind = (typeof RECAP_NOTE_KINDS)[number];

/** A note as the validator reads it; the stored note has more. */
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

const recapNoteLabel = (number: number) => `R${number}`;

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
