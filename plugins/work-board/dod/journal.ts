/**
 * The text of the Definition of done notes on a card. A note stores one change; notes written before archive v48 store both whole
 * lists (or the item text, for a mark), and both forms are read. The feed loads this module too: it must not import Node code.
 */
import type { DodItem } from "./store";

export type DodOperation = "add" | "edit" | "remove" | "reorder";

export type DodNote =
  | { kind: "created"; actor: string; texts: unknown }
  | { kind: "override"; actor: string; reason: string }
  | { kind: "invalidated"; actor: string; id: string }
  /** The old form of the four changes: the whole list before and after. */
  | { kind: "lists"; operation: DodOperation; actor: string; before: DodItem[]; after: DodItem[] }
  | { kind: "edit"; actor: string; number: number; id: string; before: string; after: string }
  | { kind: "add"; actor: string; number: number; id: string; text: string }
  | { kind: "remove"; actor: string; number: number; id: string; text: string; checked: boolean }
  /** `numbers`: the old numbers of the items, in the new order. */
  | { kind: "reorder"; actor: string; numbers: number[] }
  /** A new mark has a `number` and no `text`; an old one has the `text` and no `number`. */
  | { kind: "mark"; actor: string; checked: boolean; id: string; number: number | null; text: string | null; detail: string };

/** Read one JSON value without treating delimiters inside strings as syntax. */
function token(text: string): [unknown, string] {
  const start = text[0];
  if (start !== '[' && start !== '"') throw new Error("Invalid Definition of done journal token");
  let quoted = false, escaped = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') {
        quoted = false;
        if (start === '"') return [JSON.parse(text.slice(0, i + 1)), text.slice(i + 1)];
      }
    } else if (c === '"') quoted = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth === 0) return [JSON.parse(text.slice(0, i + 1)), text.slice(i + 1)];
    }
  }
  throw new Error("Invalid Definition of done journal token");
}

function quoted(text: string): [string, string] {
  if (text[0] !== '"') throw new Error("Invalid Definition of done journal token");
  const [value, rest] = token(text);
  return [value as string, rest];
}

/** A stored list of items, checked for shape only; the replay also checks the texts. */
export function dodListItems(value: unknown): DodItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw new Error("Invalid Definition of done journal items");
  return value.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).sort().join(',') !== 'checked,id,text' || typeof item.id !== 'string' || !item.id || typeof item.text !== 'string' || typeof item.checked !== 'boolean') throw new Error("Invalid Definition of done journal item");
    return { id: item.id, text: item.text, checked: item.checked };
  });
}

/** Null for a body that is no Definition of done note; throws for a recognized note with a malformed rest. */
export function parseDodNote(body: string): DodNote | null {
  if (!body.startsWith("Definition of done ")) return null;
  let match: RegExpExecArray | null;
  if ((match = /^Definition of done created by (.*?): (?=\[)/.exec(body))) {
    const [texts, trailing] = token(body.slice(match[0].length));
    if (trailing) throw new Error("Invalid Definition of done creation history");
    return { kind: "created", actor: match[1]!, texts };
  }
  if ((match = /^Definition of done evidence invalidated by (.*?): item (\S+) text changed$/.exec(body))) return { kind: "invalidated", actor: match[1]!, id: match[2]! };
  if ((match = /^Definition of done override by (.*?): (.*)$/.exec(body))) return { kind: "override", actor: match[1]!, reason: match[2]! };
  if ((match = /^Definition of done (add|edit|remove|reorder) by (.*?): (?=\[|item \d|items \d)/.exec(body))) {
    const operation = match[1] as DodOperation;
    const actor = match[2]!;
    const rest = body.slice(match[0].length);
    if (rest.startsWith("[")) {
      const [before, afterBefore] = token(rest);
      if (!afterBefore.startsWith(' → ')) throw new Error("Invalid Definition of done edit journal");
      const [after, trailing] = token(afterBefore.slice(3));
      if (trailing) throw new Error("Invalid Definition of done edit journal");
      return { kind: "lists", operation, actor, before: dodListItems(before), after: dodListItems(after) };
    }
    if (operation === "reorder") {
      const numbers = /^items (\d+(?:, \d+)*)$/.exec(rest);
      if (!numbers) throw new Error("Invalid Definition of done edit journal");
      return { kind: "reorder", actor, numbers: numbers[1]!.split(", ").map(Number) };
    }
    const head = /^item (\d+) (\S+) /.exec(rest);
    if (!head) throw new Error("Invalid Definition of done edit journal");
    const [text, suffix] = quoted(rest.slice(head[0].length));
    const item = { actor, number: Number(head[1]), id: head[2]! };
    if (operation === "add" && !suffix) return { kind: "add", ...item, text };
    if (operation === "remove" && (!suffix || suffix === " (checked)")) return { kind: "remove", ...item, text, checked: !!suffix };
    if (operation === "edit" && suffix.startsWith(' → ')) {
      const [after, trailing] = quoted(suffix.slice(3));
      if (!trailing) return { kind: "edit", ...item, before: text, after };
    }
    throw new Error("Invalid Definition of done edit journal");
  }
  if ((match = /^Definition of done (checked|unchecked) by (.*?): item (?=\S)/.exec(body))) {
    const checked = match[1] === "checked";
    const rest = body.slice(match[0].length);
    const prefix = checked ? '; evidence: ' : '; reason: ';
    const compact = /^(\d+) ([^\s;"]+)(?=;)/.exec(rest);
    let number: number | null = null, id: string, text: string | null = null, suffix: string;
    if (compact) {
      number = Number(compact[1]);
      id = compact[2]!;
      suffix = rest.slice(compact[0].length);
    } else {
      const old = /^(\S+) /.exec(rest);
      if (!old) throw new Error("Invalid Definition of done check journal");
      id = old[1]!;
      [text, suffix] = quoted(rest.slice(old[0].length));
    }
    if (!suffix.startsWith(prefix)) throw new Error("Invalid Definition of done check journal");
    return { kind: "mark", actor: match[2]!, checked, id, number, text, detail: suffix.slice(prefix.length) };
  }
  return null;
}

/** True for a note only a build that reads archive v48 understands. */
export function isCompactDodNote(body: string): boolean {
  let note: DodNote | null;
  try { note = parseDodNote(body); } catch { return false; }
  if (!note) return false;
  return note.kind === "edit" || note.kind === "add" || note.kind === "remove" || note.kind === "reorder" || (note.kind === "mark" && note.number !== null);
}

/**
 * The items as they were before `note`. `previousNote` is the one written right before it: an edit that follows the
 * invalidation of its item's evidence took the mark away. Throws when the note does not fit `items`.
 */
export function undoDodNote(items: readonly DodItem[], note: DodNote, previousNote: DodNote | null): DodItem[] {
  if (note.kind === "override" || note.kind === "invalidated") return [...items];
  if (note.kind === "created") throw new Error("Unknown Definition of done journal entry");
  if (note.kind === "lists") {
    if (JSON.stringify(note.after) !== JSON.stringify(items)) throw new Error("Invalid Definition of done edit history");
    return note.before;
  }
  if (note.kind === "mark") {
    const index = items.findIndex(item => item.id === note.id);
    const item = items[index];
    if (!item || item.checked !== note.checked || (note.text !== null && item.text !== note.text) || (note.number !== null && note.number !== index + 1)) throw new Error("Invalid Definition of done check history");
    return items.map((other, i) => i === index ? { ...other, checked: !note.checked } : other);
  }
  const previous = [...items];
  if (note.kind === "reorder") {
    if (note.numbers.length !== items.length || new Set(note.numbers).size !== items.length || note.numbers.some(number => number < 1 || number > items.length)) throw new Error("Invalid Definition of done edit history");
    note.numbers.forEach((number, i) => { previous[number - 1] = items[i]!; });
    return previous;
  }
  const item = items[note.number - 1];
  if (note.kind === "remove") {
    if (note.number < 1 || note.number > items.length + 1 || items.some(other => other.id === note.id)) throw new Error("Invalid Definition of done edit history");
    previous.splice(note.number - 1, 0, { id: note.id, text: note.text, checked: note.checked });
  } else if (note.kind === "add") {
    if (!item || note.number !== items.length || item.id !== note.id || item.text !== note.text || item.checked) throw new Error("Invalid Definition of done edit history");
    previous.pop();
  } else {
    if (!item || item.id !== note.id || item.text !== note.after || item.checked) throw new Error("Invalid Definition of done edit history");
    previous[note.number - 1] = { id: item.id, text: note.before, checked: previousNote?.kind === "invalidated" && previousNote.id === item.id };
  }
  return previous;
}

const note = (operation: string, actor: string, change: string) => `Definition of done ${operation} by ${actor}: ${change}`;

/** The note of one change that turned `before` into `after`; `id` names the item of an edit. */
export function dodChangeNote(operation: DodOperation, actor: string, before: readonly DodItem[], after: readonly DodItem[], id?: string): string {
  if (operation === "reorder") return note(operation, actor, `items ${after.map(item => before.findIndex(old => old.id === item.id) + 1).join(", ")}`);
  const list = operation === "add" ? after : before;
  const other = operation === "add" ? before : after;
  const index = list.findIndex(item => operation === "edit" ? item.id === id : !other.some(candidate => candidate.id === item.id));
  const item = list[index]!;
  const text = JSON.stringify(item.text);
  const change = operation === "edit" ? `${text} → ${JSON.stringify(after[index]!.text)}`
    : operation === "remove" && item.checked ? `${text} (checked)` : text;
  return note(operation, actor, `item ${index + 1} ${item.id} ${change}`);
}

export function dodMarkNote(checked: boolean, actor: string, number: number, id: string, detail: string): string {
  return note(checked ? "checked" : "unchecked", actor, `item ${number} ${id}; ${checked ? "evidence" : "reason"}: ${detail}`);
}
