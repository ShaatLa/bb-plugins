import { normalizeDodItems, normalizeDodText } from "../dod/text";
import { dodListItems, parseDodNote, undoDodNote, type DodNote } from "../dod/journal";
import type { DodItem } from "../dod/store";
import type { Comment } from "../shared/contract";

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The comment a check note names as its proof; a URL is its own proof. */
export function journalProofId(body: string): string | null {
  if (!body.startsWith("Definition of done checked ")) return null;
  const note = parseDodNote(body);
  if (note?.kind !== "mark") return null;
  return /^https:\/\//i.test(note.detail) ? null : note.detail;
}

function items(value: unknown): DodItem[] {
  const result = dodListItems(value);
  if (new Set(result.map(item => item.id)).size !== result.length || normalizeDodItems(result.map(item => item.text)).some((text, i) => text !== result[i]!.text)) throw new Error("Invalid Definition of done journal items");
  return result;
}

/** The list a change note leads to from `current`; a note that names another item, number or text is refused. */
function changedList(current: DodItem[], note: Extract<DodNote, { kind: "lists" | "edit" | "add" | "remove" | "reorder" }>): DodItem[] {
  const refuse = () => new Error("Definition of done journal does not follow local state");
  if (note.kind === "lists") {
    if (!equal(items(note.before), current)) throw refuse();
    return items(note.after);
  }
  if (note.kind === "reorder") {
    if (note.numbers.length !== current.length || note.numbers.some(number => !current[number - 1])) throw refuse();
    return items(note.numbers.map(number => current[number - 1]!));
  }
  if (note.kind === "add") {
    if (note.number !== current.length + 1) throw refuse();
    return items([...current, { id: note.id, text: note.text, checked: false }]);
  }
  const item = current[note.number - 1];
  if (!item || item.id !== note.id) throw refuse();
  if (note.kind === "remove") {
    if (item.text !== note.text || item.checked !== note.checked) throw refuse();
    return items(current.filter(other => other !== item));
  }
  if (item.text !== note.before) throw refuse();
  return items(current.map(other => other === item ? { id: item.id, text: note.after, checked: false } : other));
}

/** Validate every mutation after the common history; report items whose grants must be revoked. */
export function replayDodTail(initial: DodItem[], tail: Comment[], expected: DodItem[]): Set<string> {
  let current = items(initial);
  const changed = new Set<string>();
  let invalidated: string | null = null;
  for (const comment of tail) {
    const note = parseDodNote(comment.body);
    if (note?.kind === "invalidated") {
      if (invalidated || !current.some(item => item.id === note.id && item.checked)) throw new Error("Invalid Definition of done invalidation note");
      invalidated = note.id;
      continue;
    }
    if (note?.kind === "override") {
      if (invalidated) throw new Error("Unmatched Definition of done invalidation note");
      if (normalizeDodText(note.reason) !== note.reason) throw new Error("Invalid Definition of done override reason");
      continue;
    }
    if (note && note.kind !== "mark" && note.kind !== "created") {
      const next = changedList(current, note);
      const old = new Map(current.map(item => [item.id, item]));
      const fresh = new Map(next.map(item => [item.id, item]));
      const added = next.filter(item => !old.has(item.id));
      const removed = current.filter(item => !fresh.has(item.id));
      const mutated = current.filter(item => fresh.has(item.id) && !equal(item, fresh.get(item.id)));
      const orderUnchanged = equal(current.filter(item => fresh.has(item.id)).map(item => item.id), next.filter(item => old.has(item.id)).map(item => item.id));
      const op = note.kind === "lists" ? note.operation : note.kind;
      const valid = op === 'add' ? added.length === 1 && !added[0]!.checked && !removed.length && !mutated.length && orderUnchanged && next.at(-1)!.id === added[0]!.id
        : op === 'remove' ? removed.length === 1 && !added.length && !mutated.length && orderUnchanged
        : op === 'edit' ? !added.length && !removed.length && mutated.length === 1 && orderUnchanged && mutated[0]!.text !== fresh.get(mutated[0]!.id)!.text && !fresh.get(mutated[0]!.id)!.checked
        : !added.length && !removed.length && !mutated.length && !equal(current, next);
      if (!valid) throw new Error("Invalid Definition of done journal operation");
      if (op === 'edit' && mutated[0]!.checked !== (invalidated === mutated[0]!.id) || invalidated && (op !== 'edit' || invalidated !== mutated[0]!.id)) throw new Error("Unmatched Definition of done invalidation note");
      invalidated = null;
      for (const item of [...removed, ...mutated]) changed.add(item.id);
      current = next;
      continue;
    }
    if (invalidated) throw new Error("Unmatched Definition of done invalidation note");
    if (note?.kind !== "mark") throw new Error("Unknown Definition of done journal entry");
    const index = current.findIndex(candidate => candidate.id === note.id);
    const item = current[index];
    if (!item || item.checked === note.checked || (note.text !== null && note.text !== item.text) || (note.number !== null && note.number !== index + 1)) throw new Error("Invalid Definition of done check journal");
    const { detail, checked } = note;
    if (normalizeDodText(detail) !== detail) throw new Error("Invalid Definition of done check detail");
    if (checked && /^https:\/\//i.test(detail)) {
      if (!/^https:\/\/[^/?#\\\s]+(?:[/?#][^\\\s]*)?$/i.test(detail) || /%(?![0-9a-f]{2})/i.test(detail)) throw new Error("Invalid Definition of done evidence URL");
      try { const url = new URL(detail); if (!url.hostname || url.username || url.password) throw new Error(); } catch { throw new Error("Invalid Definition of done evidence URL"); }
    }
    item.checked = checked;
    changed.add(item.id);
  }
  if (invalidated || !equal(current, expected)) throw new Error("Definition of done journal does not explain the final items");
  return changed;
}

/** Validate an entire imported journal, including a fresh restore with no local baseline. */
export function validateDodJournal(journal: Comment[], final: DodItem[]): void {
  const creation = journal.length ? parseDodNote(journal[0]!.body) : null;
  if (creation?.kind !== "created") throw new Error("Definition of done journal has no creation entry");
  const notes = journal.map(comment => parseDodNote(comment.body));
  let current = items(final);
  for (let i = notes.length - 1; i > 0; i--) {
    const note = notes[i];
    if (!note) throw new Error("Unknown Definition of done journal entry");
    current = undoDodNote(current, note, notes[i - 1] ?? null);
  }
  if (!equal(creation.texts, current.map(item => item.text)) || current.some(item => item.checked)) throw new Error("Invalid Definition of done creation history");
  replayDodTail(current, journal.slice(1), final);
}
